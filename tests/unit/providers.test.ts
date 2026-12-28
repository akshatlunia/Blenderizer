// Each provider's adapter against a stand-in server that speaks its protocol.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type TestContext, test } from "node:test";
import { ClaudeChat, listClaudeModels, withoutAbandonedBlocks } from "../../src/llm/claude.ts";
import { explainError } from "../../src/llm/index.ts";
import { LocalChat, checkLocalModel, normalizeUrl } from "../../src/llm/local.ts";
import { OpenAIChat, listOpenAIModels } from "../../src/llm/openai.ts";
import type { ChatModel, ChatOptions, Turn } from "../../src/llm/types.ts";

type Reply = object[] | { status: number; body: object };

/** Answers each POST with the next reply: a list of stream events, or an error. */
async function fakeServer(t: TestContext, replies: Reply[], models: object[] = []) {
  const requests: any[] = [];
  const headers: any[] = [];
  const server = createServer(async (request, response) => {
    if (request.method === "GET") {
      const found = request.url!.includes("/models");
      response.writeHead(found ? 200 : 404, { "content-type": "application/json" });
      return response.end(JSON.stringify(found ? { object: "list", data: models, has_more: false } : {}));
    }
    let body = "";
    for await (const chunk of request) body += chunk;
    requests.push(JSON.parse(body));
    headers.push(request.headers);
    const reply = replies.shift() ?? { status: 500, body: {} };
    if (!Array.isArray(reply)) {
      response.writeHead(reply.status, { "content-type": "application/json", "x-should-retry": "false" });
      return response.end(JSON.stringify(reply.body));
    }
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const event of reply as { type?: string }[]) {
      response.write(`${event.type ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`);
    }
    response.end(reply.some((event) => "choices" in event) ? "data: [DONE]\n\n" : undefined);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(() => server.close());
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, requests, headers };
}

const options = (baseURL: string, model: string): ChatOptions => ({
  apiKey: "test-key",
  baseURL,
  model,
  system: "Be brief.",
  tools: [{ name: "look", description: "Look", schema: { type: "object", properties: {} } }],
});

async function respond(chat: ChatModel): Promise<Turn & { text: string }> {
  let text = "";
  return { ...(await chat.respond((part) => (text += part), new AbortController().signal)), text };
}

const RESULT = { text: "Seen", pictures: [{ mediaType: "image/jpeg" as const, data: "QUJD" }] };

// --- Claude

const claude = (stop_reason: string, ...blocks: [object, ...object[]][]) => [
  { type: "message_start", message: { id: "m", type: "message", role: "assistant", model: "x", content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 } } },
  ...blocks.flatMap(([content_block, ...deltas], index) => [
    { type: "content_block_start", index, content_block },
    ...deltas.map((delta) => ({ type: "content_block_delta", index, delta })),
    { type: "content_block_stop", index },
  ]),
  { type: "message_delta", delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 5 } },
  { type: "message_stop" },
];

test("Claude: shows notes, calls tools and sends everything back unchanged", async (t) => {
  const { url, requests, headers } = await fakeServer(t, [
    claude(
      "tool_use",
      [{ type: "thinking", thinking: "", signature: "" }, { type: "signature_delta", signature: "hidden" }],
      [{ type: "thinking", thinking: "", signature: "" }, { type: "thinking_delta", thinking: "Having a look." }, { type: "signature_delta", signature: "note" }],
      [{ type: "tool_use", id: "t1", name: "look", input: {} }, { type: "input_json_delta", partial_json: '{"a":' }, { type: "input_json_delta", partial_json: "1}" }],
    ),
    claude("end_turn", [{ type: "text", text: "" }, { type: "text_delta", text: "Done." }]),
  ]);
  const chat = new ClaudeChat(options(url, "claude-opus-5-6"));
  chat.addUserMessage("Hi");
  const first = await respond(chat);
  assert.deepEqual(first, { stop: "tools", text: "Having a look.", toolCalls: [{ id: "t1", name: "look", input: { a: 1 } }] });
  chat.addToolResults([{ id: "t1", ...RESULT }]);
  assert.deepEqual(await respond(chat), { stop: "done", text: "Done.", toolCalls: [] });

  assert.equal(headers[0].authorization, "Bearer test-key");
  assert.equal(requests[0].fallbacks, "default");
  const [, assistant, results] = requests[1].messages;
  assert.deepEqual(assistant.content.map((b: any) => b.signature ?? b.id), ["hidden", "note", "t1"]);
  assert.equal(results.content[0].content[1].source.data, "QUJD");
  // Earlier messages must not change, or Claude rejects its own thinking.
  assert.deepEqual(requests[1].messages[0], requests[0].messages[0]);
  assert.deepEqual([requests[1].system, requests[1].tools], [requests[0].system, requests[0].tools]);
});

test("Claude: a refused reply leaves no trace, and a cut-off one runs nothing", async (t) => {
  const { url, requests } = await fakeServer(t, [
    claude("refusal", [{ type: "text", text: "" }, { type: "text_delta", text: "I" }]),
    claude("max_tokens", [{ type: "tool_use", id: "t1", name: "look", input: {} }, { type: "input_json_delta", partial_json: "{" }]),
  ]);
  const chat = new ClaudeChat(options(url, "claude-opus-5-6"));
  chat.addUserMessage("Hi");
  assert.equal((await respond(chat)).stop, "refused");
  const cut = await respond(chat);
  assert.equal(requests[1].messages.length, 1);
  assert.equal(cut.stop, "length");
  assert.equal(cut.toolCalls.length, 1);
});

test("Claude: drops what a declined model left unfinished", () => {
  const blocks = ["text", "thinking", "tool_use", "fallback", "thinking", "tool_use"].map((type) => ({ type }));
  assert.deepEqual(withoutAbandonedBlocks(blocks as any).map((b) => b.type), ["text", "fallback", "thinking", "tool_use"]);
  assert.equal(withoutAbandonedBlocks(blocks.slice(0, 3) as any).length, 3);
});

test("Claude: offers only models that work with these settings", async (t) => {
  const ids = ["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5", "claude-opus-5", "claude-opus-4-8", "claude-haiku-4-5-20251001"];
  const { url } = await fakeServer(t, [], ids.map((id) => ({ id, type: "model" })));
  assert.deepEqual(await listClaudeModels("k", url), { models: ids.slice(0, 3), suggested: "claude-opus-5-6" });
});

// --- OpenAI

test("OpenAI: calls tools and returns pictures with its reasoning", async (t) => {
  const output = [
    { type: "reasoning", id: "r1", summary: [], encrypted_content: "secret" },
    { type: "function_call", id: "f1", call_id: "c1", name: "look", arguments: "{}", status: "completed" },
  ];
  const { url, requests } = await fakeServer(t, [
    [{ type: "response.output_text.delta", delta: "Looking" }, { type: "response.completed", response: { output } }],
    [{ type: "response.incomplete", response: { output: [], incomplete_details: { reason: "max_output_tokens" } } }],
    [{ type: "response.failed", response: { error: { code: "server_error", message: "Broken" } } }],
  ]);
  const chat = new OpenAIChat(options(url, "gpt-6.2-sol"));
  chat.addUserMessage("Hi");
  assert.deepEqual(await respond(chat), { stop: "tools", text: "Looking", toolCalls: [{ id: "c1", name: "look", input: {} }] });
  chat.addToolResults([{ id: "c1", ...RESULT }]);
  assert.equal((await respond(chat)).stop, "length");
  await assert.rejects(respond(chat), /Broken/);

  assert.equal(requests[0].store, false);
  assert.deepEqual(requests[0].include, ["reasoning.encrypted_content"]);
  assert.deepEqual(requests[1].input.slice(1, 3), output);
  assert.equal(requests[1].input[3].output[1].image_url, "data:image/jpeg;base64,QUJD");
});

test("OpenAI: offers only current chat models", async (t) => {
  const ids = ["gpt-4o", "gpt-6.2-sol", "gpt-6.3-astra", "gpt-6-luna-2026-05-01", "gpt-6-realtime", "gpt-image-2", "text-embedding-3-large"];
  const { url } = await fakeServer(t, [], ids.map((id, created) => ({ id, created })));
  assert.deepEqual(await listOpenAIModels("k", url), { models: ["gpt-6.3-astra", "gpt-6.2-sol"], suggested: "gpt-6.2-sol" });
});

// --- Local

const chunk = (delta: object, finish_reason: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason }] });
const call = (index: number, id: string | undefined, name: string | undefined, args: string) =>
  chunk({ tool_calls: [{ index, id, type: "function", function: { name, arguments: args } }] });

test("Local: hides thinking and joins split tool calls", async (t) => {
  const { url, requests } = await fakeServer(t, [
    [chunk({ content: "<thi" }), chunk({ content: "nk>secret</think>" }), chunk({ content: "\nOn it" }), call(0, "a", "look", '{"x"'), call(0, undefined, undefined, ":1}"), chunk({}, "tool_calls")],
    [chunk({ content: "All " }), chunk({ content: "good" }, "stop")],
  ]);
  const chat = new LocalChat(options(url, "m"));
  chat.addUserMessage("Hi");
  assert.deepEqual(await respond(chat), { stop: "tools", text: "On it", toolCalls: [{ id: "a", name: "look", input: { x: 1 } }] });
  chat.addToolResults([{ id: "a", ...RESULT }]);
  assert.deepEqual(await respond(chat), { stop: "done", text: "All good", toolCalls: [] });
  assert.deepEqual(requests[1].messages.map((m: any) => m.role), ["system", "user", "assistant", "tool", "user"]);
  assert.ok(!JSON.stringify(requests[1]).includes("secret"));
});

test("Local: copes with repeated indexes, missing ids and broken input", async (t) => {
  const { url, requests } = await fakeServer(t, [
    [call(0, "a", "look", "{}"), call(0, "b", "look", '{"broken'), chunk({}, "stop")],
    [call(0, undefined, "look", "{}"), chunk({}, "stop")],
    [chunk({}, "stop")],
  ]);
  const chat = new LocalChat(options(url, "m"));
  chat.addUserMessage("Hi");
  const first = await respond(chat);
  assert.deepEqual(first.toolCalls, [{ id: "a", name: "look", input: {} }, { id: "b", name: "look", input: undefined }]);
  assert.equal(first.stop, "tools");
  chat.addToolResults([{ id: "a", text: "" }, { id: "b", text: "" }]);
  assert.ok((await respond(chat)).toolCalls[0]!.id);
  assert.equal(requests[1].messages[2].tool_calls[1].function.arguments, "{}"); // servers parse this
  await assert.rejects(respond(chat), /empty reply/);
});

test("Local: keeps only the newest pictures and never two user messages in a row", async (t) => {
  const { url, requests } = await fakeServer(t, [[chunk({ content: "ok" }, "stop")]]);
  const chat = new LocalChat(options(url, "m"));
  chat.addUserMessage("Hi");
  chat.addToolResults([{ id: "a", text: "1", pictures: [{ mediaType: "image/jpeg", data: "T0xE" }] }]);
  chat.addToolResults([{ id: "b", text: "2", pictures: [{ mediaType: "image/jpeg", data: "TkVX" }] }]);
  chat.addUserMessage("And?");
  await respond(chat);
  const body = JSON.stringify(requests[0]);
  assert.ok(body.includes("TkVX") && !body.includes("T0xE"));
  assert.deepEqual(requests[0].messages.map((m: any) => m.role), ["system", "user", "tool", "user", "tool", "user"]);
});

test("Local: finds out what a model can do", async (t) => {
  const says = (message: object) => ({ status: 200, body: { choices: [{ message }] } });
  const paint = says({ tool_calls: [{ id: "1", type: "function", function: { name: "paint", arguments: '{"colour":"green"}' } }] });
  const abilities = async (...replies: Reply[]) => checkLocalModel((await fakeServer(t, replies)).url, "", "m");
  const expected = { context: undefined };
  assert.deepEqual(await abilities(paint, says({ content: "Yellow, then blue." })), { ...expected, tools: true, images: true });
  assert.deepEqual(await abilities(paint, says({ content: "I cannot see it." })), { ...expected, tools: true, images: false });
  assert.deepEqual(await abilities(paint, { status: 400, body: { error: { message: "no images" } } }), { ...expected, tools: true, images: false });
  assert.deepEqual(await abilities(says({ content: "Painted!" })), { ...expected, tools: false, images: false });
  assert.deepEqual(await abilities({ status: 400, body: { error: { message: "m does not support tools" } } }), { ...expected, tools: false, images: false });
});

test("Local: completes server addresses", () => {
  assert.equal(normalizeUrl("localhost:11434"), "http://localhost:11434/v1");
  assert.equal(normalizeUrl(" http://192.168.1.5:1234/v1/ "), "http://192.168.1.5:1234/v1");
  assert.equal(normalizeUrl("https://example.com/api/v3"), "https://example.com/api/v3");
});

test("explains failures in plain words", async (t) => {
  const { url } = await fakeServer(t, [{ status: 401, body: { error: { type: "authentication_error", message: "invalid x-api-key" } } }]);
  const chat = new ClaudeChat(options(url, "claude-opus-5-6"));
  chat.addUserMessage("Hi");
  const wrongKey = await respond(chat).catch((error: unknown) => explainError("claude", error));
  assert.match(wrongKey as string, /did not accept the API key/);
  const offline = await checkLocalModel("http://127.0.0.1:9/v1", "", "m").catch((error: unknown) => explainError("local", error));
  assert.match(offline as string, /Could not reach the model server/);
});
