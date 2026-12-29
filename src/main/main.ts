import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BrowserWindow, app, dialog, ipcMain, powerSaveBlocker, safeStorage, session, shell } from "electron";
import type { ChatEvent, CleanUp, ProviderChoice, ProviderInput } from "../shared.ts";
import { BlenderService } from "./blender-service.ts";
import { ChatService } from "./chat-service.ts";
import { ChatStore } from "./chat-store.ts";
import { SettingsStore } from "./settings.ts";
import { readPage, showPage } from "./web-pages.ts";

const bridgeZip = app.isPackaged
  ? join(process.resourcesPath, "blenderizer_bridge.zip")
  : join(app.getAppPath(), "build", "blenderizer_bridge.zip");

const service = new BlenderService({ version: app.getVersion(), arch: process.arch }, bridgeZip);
const settings = new SettingsStore(join(app.getPath("userData"), "settings.json"), safeStorage);

/** The chat window. Web pages have windows of their own. */
let mainWindow: BrowserWindow | null = null;
/** The user closed the window. It stays until they have decided about the chat's files. */
let closing: "no" | "asking" | "now" = "no";

const chat = new ChatService({
  settings,
  store: new ChatStore(join(app.getPath("userData"), "chats")),
  // The computer must not fall asleep in the middle of a request.
  stayAwake() {
    const id = powerSaveBlocker.start("prevent-app-suspension");
    return () => powerSaveBlocker.stop(id);
  },
  blender: service,
  async askWhereToSave(name) {
    const { filePath } = await dialog.showSaveDialog(mainWindow!, {
      title: "Export the model",
      defaultPath: join(app.getPath("documents"), `${name}.glb`),
      filters: [{ name: "glTF model", extensions: ["glb"] }],
    });
    return filePath || null;
  },
  readPage,
  emit,
});

function emit(event: ChatEvent): void {
  if (event.type === "clean-up" && closing !== "no") closing = "asking";
  mainWindow?.webContents.send("chat-event", event);
}

/** Ends the chat first, which may put a question to the user. A second click closes without waiting. */
async function closeWindow(): Promise<void> {
  if (closing === "no") {
    closing = "now";
    await chat.newChat().catch(console.error);
    if ((closing as string) === "asking") return;
  }
  closing = "now";
  mainWindow?.close();
}

function createWindow(): BrowserWindow {
  const window = new BrowserWindow({
    width: 900,
    height: 760,
    minWidth: 480,
    minHeight: 420,
    autoHideMenuBar: true,
    backgroundColor: "#1d1f23",
    webPreferences: { preload: join(__dirname, "preload.cjs"), contextIsolation: true, sandbox: true },
  });
  // The window only ever shows the app's own page.
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  window.webContents.on("will-navigate", (event) => event.preventDefault());
  mainWindow = window;
  window.on("closed", () => {
    mainWindow = null;
    for (const other of BrowserWindow.getAllWindows()) other.destroy();
  });
  return window;
}

/** `--smoke-test <file>`: open the window, record what works, quit. Used to check packaged builds. */
async function smokeTest(file: string): Promise<void> {
  const window = createWindow();
  await window.loadFile(join(__dirname, "index.html"));
  const status = await service.status();
  const ready = "document.body.dataset.ready === 'true'";
  for (let i = 0; i < 100 && !(await window.webContents.executeJavaScript(ready)); i++) {
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  const report = {
    status,
    electron: process.versions.electron,
    packaged: app.isPackaged,
    bridgeZip: existsSync(bridgeZip),
    pageReady: await window.webContents.executeJavaScript(ready),
  };
  await writeFile(file, JSON.stringify(report, null, 2));
  await writeFile(`${file}.png`, await capture(window));
}

/** Capturing fails until the window has drawn its first frame. */
async function capture(window: BrowserWindow, attempts = 20): Promise<Buffer> {
  try {
    const image = await window.webContents.capturePage();
    if (!image.isEmpty()) return image.toPNG();
  } catch (error) {
    if (attempts <= 1) throw error;
  }
  if (attempts <= 1) throw new Error("The window stayed empty.");
  await new Promise((resolve) => setTimeout(resolve, 250));
  return capture(window, attempts - 1);
}

ipcMain.handle("status", () => service.status());
ipcMain.handle("connect", () => service.connect());
ipcMain.handle("settings", () => settings.view());
ipcMain.handle("list-models", (_event, input: ProviderInput) => chat.listModels(input));
ipcMain.handle("save-provider", (_event, input: ProviderChoice) => chat.saveProvider(input));
ipcMain.handle("send", (_event, text: string) => chat.send(text));
ipcMain.handle("stop", () => chat.stop());
ipcMain.handle("new-chat", () => chat.newChat());
ipcMain.handle("list-chats", () => chat.listChats());
ipcMain.handle("open-chat", (_event, id: string) => chat.openChat(id));
ipcMain.handle("delete-chat", (_event, id: string) => chat.deleteChat(id));
ipcMain.handle("finish-chat", async (_event, id: string, deleteFiles: boolean) => {
  await chat.finishChat(id, deleteFiles).catch(console.error);
  if (closing === "asking") void closeWindow();
});
ipcMain.handle("set-clean-up", (_event, choice: CleanUp) => settings.setCleanUp(choice));
ipcMain.handle("restore", (_event, copy: string) => chat.restore(copy));
ipcMain.handle("export-model", () => chat.exportModel());
ipcMain.handle("show-export", (_event, path: string) => {
  if (chat.isExport(path)) shell.showItemInFolder(path);
});
ipcMain.handle("open-link", (_event, url: string) => showPage(url));
ipcMain.handle("answer-approval", (_event, id: string, allow: boolean) => chat.answerApproval(id, allow));

const smokeTestIndex = process.argv.indexOf("--smoke-test");
const smokeTestFile = smokeTestIndex === -1 ? undefined : process.argv[smokeTestIndex + 1];

if (!smokeTestFile && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (mainWindow?.isMinimized()) mainWindow.restore();
    mainWindow?.focus();
  });
  app.on("window-all-closed", () => {
    void chat.stop();
    service.dispose();
    app.quit();
  });
  void app.whenReady().then(async () => {
    session.defaultSession.setPermissionRequestHandler((_contents, _permission, allow) => allow(false));
    await settings.load();
    if (smokeTestFile) {
      try {
        await smokeTest(smokeTestFile);
        app.exit(0);
      } catch (error) {
        console.error(error);
        app.exit(1);
      }
    } else {
      const window = createWindow();
      window.on("close", (event) => {
        if (closing === "now") return;
        event.preventDefault();
        void closeWindow();
      });
      await window.loadFile(join(__dirname, "index.html"));
    }
  });
}
