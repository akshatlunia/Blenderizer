// Drives the app's real window, with a real Blender and a scripted model server.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, readdir, writeFile } from "node:fs/promises";
import { type Server, createServer } from "node:http";
import { createRequire } from "node:module";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { type TestBlender, openTestBlender } from "./test-blender.ts";

const root = join(import.meta.dirname, "..", "..");
const electron = createRequire(import.meta.url)("electron") as unknown as string;

let blender: TestBlender;
let app: ChildProcess;
let model: Server;
let page: WebSocket;
let main: WebSocket; // the app's main process
let nextId = 1;

/** What the model says next: text, a tool call, or nothing until the app gives up. */
type Line = string | { tool: string; input: object } | "wait";
const script: Line[] = [];

function startModel(): Promise<string> {
  model = createServer(async (request, response) => {
    const json = (body: object) => (response.setHeader("content-type", "application/json"), response.end(JSON.stringify(body)));
    if (request.url === "/v1/models") return json({ object: "list", data: [{ id: "test-model" }] });
    if (request.method !== "POST") return response.writeHead(404).end();
    let body = "";
    for await (const chunk of request) body += chunk;
    const { stream, messages } = JSON.parse(body);
    if (!stream) {
      // The two checks made when a model is chosen.
      const paint = { tool_calls: [{ id: "p", type: "function", function: { name: "paint", arguments: '{"colour":"green"}' } }] };
      return json({ choices: [{ message: JSON.stringify(messages).includes("image_url") ? { content: "Yellow and blue" } : paint }] });
    }
    const line = script.shift() ?? "Nothing left to say.";
    response.writeHead(200, { "content-type": "text/event-stream" });
    if (line === "wait") return void response.write(": waiting\n\n");
    const delta =
      typeof line === "string"
        ? { content: line }
        : { tool_calls: [{ index: 0, id: `c${nextId++}`, function: { name: line.tool, arguments: JSON.stringify(line.input) } }] };
    response.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  return new Promise((resolve) =>
    model.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(model.address() as AddressInfo).port}`)),
  );
}

async function until<T>(what: string, check: () => Promise<T>, seconds = 15): Promise<NonNullable<T>> {
  for (const end = Date.now() + seconds * 1000; Date.now() < end; await new Promise((r) => setTimeout(r, 100))) {
    const value = await check().catch(() => undefined);
    if (value) return value;
  }
  throw new Error(`Timed out waiting until ${what}. The window says: ${await run("document.body.innerText")}`);
}

/** Sends a command to the window through Chromium's debugging port. */
function devtools(method: string, params: object = {}, target = page): Promise<any> {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const listen = ({ data }: MessageEvent) => {
      const message = JSON.parse(data as string);
      if (message.id !== id) return;
      target.removeEventListener("message", listen);
      if (message.error || message.result.exceptionDetails) reject(new Error(JSON.stringify(message)));
      else resolve(message.result);
    };
    target.addEventListener("message", listen);
    target.send(JSON.stringify({ id, method, params }));
  });
}

const run = async (expression: string) =>
  (await devtools("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result.value;
/** Runs code in the main process, where `electron` is available. */
const runInMain = async (expression: string) =>
  (await devtools("Runtime.evaluate", { expression: `{ const electron = process.mainModule.require("electron"); ${expression} }`, awaitPromise: true, returnByValue: true }, main)).result.value;
const visible = (selector: string) => run(`!!document.querySelector(${JSON.stringify(selector)})?.checkVisibility()`);
const click = async (selector: string) => {
  await until(`${selector} can be clicked`, async () => (await visible(selector)) && !(await run(`document.querySelector(${JSON.stringify(selector)}).disabled`)));
  await run(`document.querySelector(${JSON.stringify(selector)}).click()`);
};
const type = async (selector: string, text: string) => {
  await run(`{ const field = document.querySelector(${JSON.stringify(selector)}); field.focus(); field.select(); }`);
  await devtools("Input.insertText", { text });
};
const says = (text: string) => until(`the chat says "${text}"`, () => run(`document.body.innerText.includes(${JSON.stringify(text)})`), 30);
const picture = async (name: string) => {
  if (!process.env.KEEP_PICTURES) return;
  const { data } = await devtools("Page.captureScreenshot");
  await writeFile(join(process.env.KEEP_PICTURES, `app-${name}.png`), data, "base64");
};

before(async () => {
  blender = await openTestBlender(); // also points BLENDERIZER_HOME at its session
  const profile = join(blender.home, "app");
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE; // set inside some editors
  app = spawn(electron, [`--inspect=0`, root, `--user-data-dir=${profile}`, "--remote-debugging-port=0"], { env, stdio: ["ignore", "ignore", "pipe"] });
  let messages = "";
  app.stderr!.on("data", (data) => (messages += data));
  const port = await until("the app has started", async () =>
    (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0], 30).catch(() => assert.fail("the app did not start"));
  const target = await until("the window is open", async () =>
    ((await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as any[]).find((t) => t.type === "page" && t.url.endsWith("index.html")));
  page = new WebSocket(target.webSocketDebuggerUrl);
  await once(page, "open");
  await says("Connected to Blender");
  const inspector = await until("the main process can be inspected", async () => messages.match(/ws:\/\/127\.0\.0\.1:\d+\/[\w-]+/)?.[0]);
  main = new WebSocket(inspector);
  await once(main, "open");
});

after(async () => {
  page?.close();
  main?.close();
  if (app && app.exitCode === null) {
    app.kill();
    await once(app, "exit");
  }
  model?.close();
  model?.closeAllConnections();
  await blender?.close();
});

test("chooses a local model", async () => {
  const url = await startModel();
  assert.equal(await run("document.getElementById('send').disabled"), true);
  await picture("start");
  await click("#choose-model");
  await click("input[value=local]");
  await type("#url", url);
  assert.equal(await visible("#search-key"), true);
  await click("#web"); // off, then on again
  assert.equal(await visible("#search-key"), false);
  await click("#web");
  await picture("settings");
  await click("#find");
  await click("#save");
  await says("Using test-model");
});

test("builds, looks and asks before touching files", async () => {
  script.push(
    { tool: "run_python", input: { explanation: "Making a tall red box", code: "bpy.data.objects['Cube'].name = 'Tower'\nbpy.data.objects['Tower'].scale.z = 3" } },
    { tool: "view_model", input: { angles: ["perspective", "front"] } },
    { tool: "run_python", input: { explanation: "Saving it", code: "import os\nos.mkdir('never')" } },
    "All **done**.",
  );
  await type("#input", "Make a tower");
  await click("#send");
  await until("the app asks for permission", () => visible(".approval"), 30);
  await picture("approval");
  assert.match(await run("document.querySelector('.approval').innerText"), /reads or writes files/);
  await click(".approval .refuse");
  await says("All done.");
  await picture("chat");
  assert.equal(await run("document.querySelectorAll('.pictures img').length"), 2);
  assert.equal(await run("[...document.images].every((image) => image.naturalWidth === 768)"), true);
  assert.deepEqual(await run("[...document.querySelectorAll('.mark')].map((mark) => mark.textContent)"), ["✓", "✓", "✕"]);
  assert.ok((await blender.client.getScene()).objects.some((o) => o.name === "Tower"));
});

test("stops when asked, and carries on afterwards", async () => {
  script.push("wait", "Back again.");
  await type("#input", "Think forever");
  await click("#send");
  await until("the model was asked", async () => script.length === 1);
  await click("#stop");
  await says("Stopped.");
  await type("#input", "Hello?");
  await click("#send");
  await says("Back again.");
});

const objects = async () => (await blender.client.getScene()).objects.map((o) => o.name).sort();

test("goes back to before a request, and forward again", async () => {
  await click(".user .link");
  await says("Blender is back to how it was before “Make a tower”.");
  assert.deepEqual(await objects(), ["Camera", "Cube", "Light"]);
  await picture("restored");
  await click(".notice .link");
  await says("Blender is back to how it was before you went back.");
  assert.deepEqual(await objects(), ["Camera", "Light", "Tower"]);
});

test("exports with the button and when asked", async () => {
  const saveAs = (path: string) =>
    runInMain(`electron.dialog.showSaveDialog = async (window, options) => { globalThis.suggested = options.defaultPath; return { canceled: false, filePath: ${JSON.stringify(path)} }; }`);
  await saveAs(join(blender.home, "button.glb"));
  await click("#export");
  await says("Saved button.glb (6 faces,");
  assert.match(await runInMain("globalThis.suggested"), /model\.glb$/);

  await saveAs(join(blender.home, "asked.glb"));
  script.push({ tool: "export_model", input: { name: "My: tower", objects: ["Tower"] } }, "Here is your file. See [the docs](https://example.com/a) or https://example.com/b.");
  await type("#input", "Export it");
  await click("#send");
  await says("Here is your file.");
  assert.match(await runInMain("globalThis.suggested"), /My tower\.glb$/);
  for (const name of ["button", "asked"]) assert.equal((await readFile(join(blender.home, `${name}.glb`))).toString("latin1", 0, 4), "glTF");
  assert.deepEqual(await run("[...document.querySelectorAll('.reply:last-of-type a')].map((a) => a.href)"), ["https://example.com/a", "https://example.com/b"]);
  await picture("exported");
});

test("opens sources in a window of the app, but nothing on this computer", async () => {
  const count = "electron.BrowserWindow.getAllWindows().length";
  await run(`window.blenderizer.openLink("file:///C:/Windows/win.ini")`);
  assert.equal(await runInMain(count), 1);
  await run(`window.blenderizer.openLink("http://127.0.0.1:1/")`);
  await until("it says that the page is not available", () => runInMain(`electron.BrowserWindow.getAllWindows().some((w) => w.getTitle().startsWith("Could not open"))`));
  await runInMain(`for (const w of electron.BrowserWindow.getAllWindows()) if (w.getTitle().startsWith("Could not open")) w.close()`);
  await until("the window is closed", async () => (await runInMain(count)) === 1);
});

test("starts a new chat, and asks about the old one's files", async () => {
  await click("#new-chat");
  await until("the app asks about the files", () => visible("#finish"));
  await picture("finish");
  await click("#finish button[value=keep]");
  await until("the log is empty", () => run("document.getElementById('log').childElementCount === 0"));
  assert.equal(await visible("#examples"), true);
});

test("opens a saved chat, with its pictures and copies", async () => {
  await click("#open-chats");
  await says("Make a tower");
  await picture("chats");
  await click("#chat-list .open");
  await says("All done.");
  assert.equal(await run("[...document.querySelectorAll('.pictures img')].filter((image) => image.naturalWidth === 768).length"), 2);
  await click(".user .link");
  await until("the scene is back", async () => (await objects()).includes("Cube"));
});

test("closing the app asks too, and can delete the files", async () => {
  await runInMain("electron.BrowserWindow.getAllWindows()[0].close()");
  await until("the app asks about the files", () => visible("#finish"));
  await run("document.getElementById('finish-always').checked = true");
  const exited = once(app, "exit");
  void run("document.querySelector('#finish button[value=delete]').click()").catch(() => {}); // the window closes before it answers
  await until("the window is gone", async () => page.readyState !== WebSocket.OPEN);
  main.close(); // the process waits for its inspector
  await exited;
  const profile = join(blender.home, "app");
  assert.equal(JSON.parse(await readFile(join(profile, "settings.json"), "utf8")).cleanUp, "delete");
  const [chat] = await readdir(join(profile, "chats"));
  assert.deepEqual(await readdir(join(profile, "chats", chat!)), ["chat.json"]);
});
