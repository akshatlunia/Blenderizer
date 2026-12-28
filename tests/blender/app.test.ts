// Drives the app's real window, with a real Blender and a scripted model server.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { readFile, writeFile } from "node:fs/promises";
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
function devtools(method: string, params: object = {}): Promise<any> {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const listen = ({ data }: MessageEvent) => {
      const message = JSON.parse(data as string);
      if (message.id !== id) return;
      page.removeEventListener("message", listen);
      if (message.error || message.result.exceptionDetails) reject(new Error(JSON.stringify(message)));
      else resolve(message.result);
    };
    page.addEventListener("message", listen);
    page.send(JSON.stringify({ id, method, params }));
  });
}

const run = async (expression: string) =>
  (await devtools("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true })).result.value;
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
  app = spawn(electron, [root, `--user-data-dir=${profile}`, "--remote-debugging-port=0"], { env, stdio: "ignore" });
  const port = await until("the app has started", async () =>
    (await readFile(join(profile, "DevToolsActivePort"), "utf8")).split("\n")[0], 30).catch(() => assert.fail("the app did not start"));
  const target = await until("the window is open", async () =>
    ((await (await fetch(`http://127.0.0.1:${port}/json`)).json()) as any[]).find((t) => t.type === "page" && t.url.endsWith("index.html")));
  page = new WebSocket(target.webSocketDebuggerUrl);
  await once(page, "open");
  await says("Connected to Blender");
});

after(async () => {
  page?.close();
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
  await click("#stop");
  await says("Stopped.");
  await type("#input", "Hello?");
  await click("#send");
  await says("Back again.");
});

test("starts a new chat", async () => {
  await click("#new-chat");
  await until("the log is empty", () => run("document.getElementById('log').childElementCount === 0"));
  assert.equal(await visible("#examples"), true);
});
