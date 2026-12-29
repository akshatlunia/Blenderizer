// Saving and reopening chats, with a stand-in for Blender and for the model.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { type TestContext, test } from "node:test";
import type { BlenderClient } from "../../src/blender/client.ts";
import { ChatService } from "../../src/main/chat-service.ts";
import { ChatStore, MAX_COPIES, recap } from "../../src/main/chat-store.ts";
import { SettingsStore } from "../../src/main/settings.ts";
import type { ChatEvent } from "../../src/shared.ts";

const cipher = { isEncryptionAvailable: () => true, encryptString: (text: string) => Buffer.from(text), decryptString: (data: Buffer) => data.toString() };

/** Writes the files that Blender would. */
const blender = {
  async runPython(code: string) {
    if (code.includes("save_as_mainfile")) {
      const path = JSON.parse(JSON.parse(code.match(/path = json\.loads\((".*")\)/)![1]!));
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, "copy");
      return { ok: true, result: { file: null, named: false } };
    }
    return { ok: true, output: "", result: null };
  },
  async viewModel({ shots }: { shots: { path: string }[] }) {
    for (const { path } of shots) {
      await mkdir(dirname(path), { recursive: true });
      await writeFile(path, "picture");
    }
    return { files: shots.map(({ path }) => path) };
  },
} as unknown as BlenderClient;

async function setup(t: TestContext) {
  const folder = await mkdtemp(join(tmpdir(), "blenderizer-chats-"));
  const requests: any[] = [];
  const server = createServer(async (request, response) => {
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body));
    const last = requests.at(-1).messages.at(-1);
    const view = { tool_calls: [{ index: 0, id: "v", function: { name: "view_model", arguments: '{"angles":["front"]}' } }] };
    const delta = JSON.stringify(last).includes("Look") ? view : { content: "Fine." };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.end(`data: ${JSON.stringify({ choices: [{ delta, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.close();
    await rm(folder, { recursive: true, force: true });
  });
  const settings = new SettingsStore(join(folder, "settings.json"), cipher);
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const use = (model: string) => settings.use("local", { model, url, images: true, web: true, key: "", searchKey: "" });
  await use("m");
  /** A fresh start of the app, on the same folder. */
  const start = () => {
    const events: ChatEvent[] = [];
    let idle = () => {};
    const store = new ChatStore(join(folder, "chats"));
    const service = new ChatService({
      settings,
      store,
      blender: { client: blender, blenderVersion: "5.3" },
      askWhereToSave: async () => null,
      readPage: () => assert.fail("no pages here"),
      stayAwake: () => () => {},
      emit: (event) => (events.push(event), event.type === "idle" && idle()),
    });
    const ask = async (text: string) => {
      const finished = new Promise<void>((resolve) => (idle = resolve));
      assert.deepEqual(await service.send(text), { ok: true, value: undefined });
      await finished;
    };
    return { service, store, events, ask };
  };
  return { folder, requests, settings, use, start };
}

test("continues a saved chat exactly after a restart", async (t) => {
  const { folder, requests, start } = await setup(t);
  const first = start();
  await first.ask("Look at it");
  const before = requests.at(-1).messages;

  const second = start();
  const [chat] = await second.service.listChats();
  assert.equal(chat!.title, "Look at it");
  assert.ok(chat!.bytes > 0);
  const opened = await second.service.openChat(chat!.id);
  assert.ok(opened.ok);
  const types = opened.value.map((event) => event.type);
  assert.deepEqual(types, ["user", "copy", "step", "step-done", "text"]);
  const step = opened.value.find((event) => event.type === "step-done");
  assert.equal(Buffer.from((step as any).pictures[0].data, "base64").toString(), "picture");
  const saved = await readFile(join(folder, "chats", chat!.id, "chat.json"), "utf8");
  assert.ok(!saved.includes(Buffer.from("picture").toString("base64")), "pictures are kept as files only");

  await second.ask("And now?");
  const { messages } = requests.at(-1);
  assert.deepEqual(messages.slice(0, before.length), before);
  assert.match(JSON.stringify(messages.at(-1)), /reopened this chat[^]*And now\?/);
});

test("retells the chat to a different model, or when its files were deleted", async (t) => {
  const { requests, use, start } = await setup(t);
  await start().ask("Look at it");
  await use("other");
  const app = start();
  const [chat] = await app.service.listChats();
  await app.service.openChat(chat!.id);
  const { length } = requests;
  await app.ask("Go on");
  assert.equal(requests[length].messages.length, 2); // instructions and one message
  assert.match(JSON.stringify(requests[length].messages[1]), /User: Look at it[^]*You did: Checking how it looks[^]*You: Fine\.[^]*Go on/);

  // The app asks what to do with the files, because the chat was used.
  await app.service.newChat();
  const question = app.events.at(-1)!;
  assert.equal(question.type, "clean-up");
  await app.service.finishChat(chat!.id, true);
  assert.equal((await app.service.listChats())[0]!.bytes, 0);
  const opened = await app.service.openChat(chat!.id);
  assert.ok(opened.ok && !opened.value.some((event) => event.type === "copy"));
  assert.equal((opened.value.find((event) => event.type === "step-done") as any).pictures[0].data, "");
  // Only reading it does not raise the question again.
  app.events.length = 0;
  await app.service.newChat();
  assert.deepEqual(app.events, []);
});

test("goes back to a saved copy, and tells the model", async (t) => {
  const { requests, start } = await setup(t);
  const { service, events, ask } = start();
  await ask("Hello");
  const copy = events.find((event) => event.type === "copy")!;
  assert.deepEqual(await service.restore(copy.id), { ok: true, value: undefined });
  const restored = events.at(-1) as Extract<ChatEvent, { type: "restored" }>;
  assert.match(restored.text, /back to how it was before “Hello”/);
  assert.ok(restored.copy && restored.copy !== copy.id, "the scene can be put back again");
  assert.equal((await service.restore("nope")).ok, false);
  await ask("Next");
  assert.match(JSON.stringify(requests.at(-1).messages.at(-1)), /put the Blender scene back[^]*Next/);
});

test("keeps only the newest copies", async (t) => {
  const { folder, start } = await setup(t);
  const { service, events, ask } = start();
  for (let i = 0; i < MAX_COPIES + 2; i++) await ask(`Request ${i}`);
  const [chat] = await service.listChats();
  assert.equal((await readdir(join(folder, "chats", chat!.id, "copies"))).length, MAX_COPIES);
  assert.equal(events.filter((event) => event.type === "copies-deleted").length, 2);
  await service.deleteChat(chat!.id);
  assert.deepEqual(await readdir(join(folder, "chats")), []);
});

test("shows a step that was cut off, skips damaged chats and refuses odd names", async (t) => {
  const { folder, start } = await setup(t);
  const { store, service } = start();
  const chat = store.create("Long   title\n".repeat(20));
  assert.equal(chat.title.length, 70);
  chat.events.push({ type: "step", id: "1", label: "Building", code: null });
  await store.save(chat);
  assert.equal((await store.eventsToShow(chat)).at(-1)!.type, "step-done");
  await mkdir(join(folder, "chats", "broken"));
  await writeFile(join(folder, "chats", "broken", "chat.json"), "{");
  assert.equal((await service.listChats()).length, 1);
  await assert.rejects(store.delete("../.."));
  assert.match(recap([{ type: "user", text: "a".repeat(100) }], 50), /^\(The beginning is left out\.\)\na{50}$/);
});
