import { existsSync, rmSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { BrowserWindow, app, ipcMain, powerSaveBlocker, safeStorage, session } from "electron";
import type { ProviderInput } from "../shared.ts";
import { BlenderService } from "./blender-service.ts";
import { ChatService } from "./chat-service.ts";
import { SettingsStore } from "./settings.ts";

const bridgeZip = app.isPackaged
  ? join(process.resourcesPath, "blenderizer_bridge.zip")
  : join(app.getAppPath(), "build", "blenderizer_bridge.zip");

const service = new BlenderService({ version: app.getVersion(), arch: process.arch }, bridgeZip);
const settings = new SettingsStore(join(app.getPath("userData"), "settings.json"), safeStorage);
// Chats are not saved, so their pictures are not kept either.
const picturesFolder = join(app.getPath("userData"), "pictures");
const chat = new ChatService({
  settings,
  // The computer must not fall asleep in the middle of a request.
  stayAwake() {
    const id = powerSaveBlocker.start("prevent-app-suspension");
    return () => powerSaveBlocker.stop(id);
  },
  blender: service,
  picturesFolder,
  emit: (event) => BrowserWindow.getAllWindows()[0]?.webContents.send("chat-event", event),
});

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
ipcMain.handle("save-provider", (_event, input: ProviderInput & { model: string }) => chat.saveProvider(input));
ipcMain.handle("send", (_event, text: string) => chat.send(text));
ipcMain.handle("stop", () => chat.stop());
ipcMain.handle("new-chat", () => chat.newChat());
ipcMain.handle("answer-approval", (_event, id: string, allow: boolean) => chat.answerApproval(id, allow));

function deletePictures(): void {
  try {
    rmSync(picturesFolder, { recursive: true, force: true });
  } catch {
    // Still in use. The next start tries again.
  }
}

const smokeTestIndex = process.argv.indexOf("--smoke-test");
const smokeTestFile = smokeTestIndex === -1 ? undefined : process.argv[smokeTestIndex + 1];

if (!smokeTestFile && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    const [window] = BrowserWindow.getAllWindows();
    if (window?.isMinimized()) window.restore();
    window?.focus();
  });
  app.on("window-all-closed", () => {
    void chat.stop();
    service.dispose();
    if (!smokeTestFile) deletePictures();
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
      deletePictures(); // left behind if the app was closed by force
      await createWindow().loadFile(join(__dirname, "index.html"));
    }
  });
}
