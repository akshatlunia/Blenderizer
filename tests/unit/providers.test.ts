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

async function respond(chat: ChatModel, steps: string[] = []): Promise<Turn & { text: string }> {
  let text = "";
  const watch = {
    text: (part: string) => void (text += part),
    step: (id: string, label: string) => void steps.push(`${id}: ${label}`),
    stepDone: (id: string, failed: boolean, detail: string) => void steps.push(`${id} ${failed ? "failed" : "done"}: ${detail}`),
  };
  return { ...(await chat.respond(watch, new AbortController().signal)), text };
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

const search = (id: string, query: string): [object, object] => [
  { type: "server_tool_use", id, name: "web_search", input: {} },
  { type: "input_json_delta", partial_json: JSON.stringify({ query }) },
];
const found = (id: string) => ({ type: "web_search_tool_result", tool_use_id: id, content: [{ type: "web_search_result", title: "Mugs", url: "https://www.mugs.example/a_(b)", encrypted_content: "x", page_age: null }] });

test("Claude: shows its web searches with their sources", async (t) => {
  const cite = { type: "citations_delta", citation: { type: "web_search_result_location", url: "https://www.mugs.example/a_(b)", title: "Mugs", encrypted_index: "i", cited_text: "c" } };
  const { url, requests } = await fakeServer(t, [
    claude("pause_turn", [{ type: "text", text: "" }, { type: "text_delta", text: "Checking." }], search("s1", "mug size")),
    claude(
      "end_turn",
      [found("s1")],
      [{ type: "text", text: "" }, { type: "text_delta", text: "Mugs are " }],
      [{ type: "text", text: "", citations: [] }, { type: "text_delta", text: "10 cm tall" }, cite, cite],
      [{ type: "text", text: "" }, { type: "text_delta", text: ", usually." }],
    ),
  ]);
  const chat = new ClaudeChat({ ...options(url, "claude-opus-5-6"), web: true });
  chat.addUserMessage("How big is a mug?");
  const steps: string[] = [];
  const turn = await respond(chat, steps);
  assert.equal(turn.text, "Checking.Mugs are 10 cm tall ([mugs.example](https://www.mugs.example/a_%28b%29)), usually.");
  assert.deepEqual(steps, ['s1: Searching the web for "mug size"', "s1 done: Mugs\nhttps://www.mugs.example/a_(b)"]);
  assert.deepEqual(requests[0].tools.slice(1).map((tool: any) => [tool.name, tool.allowed_callers]), [["web_search", ["direct"]], ["web_fetch", ["direct"]]]);
  assert.deepEqual(requests[1].messages.map((m: any) => m.role), ["user", "assistant"]);
  assert.equal(chat.history.length, 3);

  // Without permission, the tools are not offered at all.
  const offline = await fakeServer(t, [claude("end_turn")]);
  await respond(new ClaudeChat(options(offline.url, "claude-opus-5-6")));
  assert.equal(offline.requests[0].tools.length, 1);
});

test("Claude: forgets a reply that fails halfway through a search", async (t) => {
  const { url } = await fakeServer(t, [claude("pause_turn", search("s1", "x")), { status: 400, body: {} }]);
  const chat = new ClaudeChat({ ...options(url, "claude-opus-5-6"), web: true });
  chat.addUserMessage("Hi");
  await assert.rejects(respond(chat));
  assert.equal(chat.history.length, 1);
});

test("Claude: drops what a declined model left unfinished", () => {
  const blocks = ["text", "thinking", "tool_use", "fallback", "thinking", "tool_use"].map((type) => ({ type }));
  assert.deepEqual(withoutAbandonedBlocks(blocks as any).map((b) => b.type), ["text", "fallback", "thinking", "tool_use"]);
  assert.equal(withoutAbandonedBlocks(blocks.slice(0, 3) as any).length, 3);
  const searches = [{ type: "server_tool_use", id: "a" }, { type: "web_search_tool_result", tool_use_id: "a" }, { type: "server_tool_use", id: "b" }, { type: "fallback" }];
  assert.deepEqual(withoutAbandonedBlocks(searches as any), [searches[0], searches[1], searches[3]]);
});

test("Claude: offers only models that work with these settings", async (t) => {
  const ids = ["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5", "claude-opus-5", "claude-opus-4-8", "claude-haiku-4-5-20251001"];
  const { url } = await fakeServer(t, [], ids.map((id) => ({ id, type: "model" })));
  assert.deepEqual(await listClaudeModels("k", url), { models: ids.slice(0, 3), suggested: "claude-opus-5-6" });
});

test("Claude: summarises a long chat and stops sending what the summary replaces", async (t) => {
  const summary = { type: "compaction_delta", content: "A secret summary", encrypted_content: null };
  const empty = { type: "compaction_delta", content: null, encrypted_content: null };
  const compaction = { type: "compaction", content: null, encrypted_content: null };
  const { url, requests, headers } = await fakeServer(t, [
    claude("end_turn", [compaction, empty], [{ type: "text", text: "" }, { type: "text_delta", text: "One." }]),
    claude("tool_use", [compaction, summary], [{ type: "tool_use", id: "t1", name: "look", input: {} }]),
    claude("end_turn", [{ type: "text", text: "" }, { type: "text_delta", text: "Two." }]),
  ]);
  const chat = new ClaudeChat(options(url, "claude-opus-5-6"));
  chat.addUserMessage("First");
  const steps: string[] = [];
  await respond(chat, steps);
  assert.equal(chat.history.length, 2, "without a summary, nothing is dropped");
  chat.addUserMessage("Second");
  assert.equal((await respond(chat, steps)).text, "");
  chat.addToolResults([{ id: "t1", ...RESULT }]);
  await respond(chat);
  assert.match(headers[0]["anthropic-beta"], /compact-2026-01-12.*server-side-fallback/);
  assert.deepEqual(requests[0].context_management.edits, [{ type: "compact_20260112", trigger: { type: "input_tokens", value: 260_000 } }]);
  assert.equal(steps.length, 4);
  // Haiku has a lower limit, and no fallback.
  const small = await fakeServer(t, [claude("end_turn", [{ type: "text", text: "" }, { type: "text_delta", text: "Hi" }])]);
  await respond(new ClaudeChat(options(small.url, "claude-haiku-5-5")));
  assert.equal(small.requests[0].context_management.edits[0].trigger.value, 90_000);
  assert.equal(small.headers[0]["anthropic-beta"], "compact-2026-01-12");
  assert.match(steps[1]!, /failed/);
  assert.match(steps[3]!, /done/);
  assert.ok(!steps.join().includes("secret"));
  assert.deepEqual(requests[2].messages.map((m: any) => m.role), ["assistant", "user"]);
  assert.equal(requests[2].messages[0].content[0].content, "A secret summary");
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

test("OpenAI: shows its web searches with their sources", async (t) => {
  const call = { type: "web_search_call", id: "w1", status: "completed", action: { type: "search", queries: ["mug size"], sources: [{ type: "url", url: "https://a.example/" }] } };
  const cite = (url: string) => ({ type: "url_citation", url, title: "A", start_index: 0, end_index: 1 });
  const text = "10 cm ([a.example](https://a.example/))";
  const part = { type: "output_text", text, annotations: [cite("https://a.example/"), cite("https://b.example/")] };
  const { url, requests } = await fakeServer(t, [
    [
      { type: "response.output_item.added", item: { type: "web_search_call", id: "w1", status: "in_progress" } },
      { type: "response.output_item.done", item: call },
      { type: "response.content_part.added", part: { type: "output_text", text: "", annotations: [] } },
      { type: "response.output_text.delta", delta: text },
      { type: "response.content_part.done", part },
      { type: "response.completed", response: { output: [call] } },
    ],
  ] as Reply[]);
  const chat = new OpenAIChat({ ...options(url, "gpt-6.2-sol"), web: true });
  chat.addUserMessage("How big is a mug?");
  const steps: string[] = [];
  assert.equal((await respond(chat, steps)).text, `${text} ([b.example](https://b.example/))`);
  assert.deepEqual(steps, ["w1: Searching the web", 'w1 done: Searched for "mug size"\n\nhttps://a.example/']);
  assert.equal(requests[0].tools[1].type, "web_search");
  assert.ok(requests[0].include.includes("web_search_call.action.sources"));
});

test("OpenAI: summarises a long chat, but keeps calls that wait for a result", async (t) => {
  const compaction = (id: string) => ({ type: "compaction", id, encrypted_content: "x" });
  const look = { type: "function_call", id: "f1", call_id: "c1", name: "look", arguments: "{}", status: "completed" };
  const { url, requests } = await fakeServer(t, [
    [
      { type: "response.output_item.added", item: compaction("k1") },
      { type: "response.output_item.done", item: compaction("k1") },
      { type: "response.completed", response: { output: [look, compaction("k1")] } },
    ],
    [{ type: "response.completed", response: { output: [compaction("k2")] } }],
  ]);
  const chat = new OpenAIChat(options(url, "gpt-6.2-sol"));
  chat.addUserMessage("Hi");
  const steps: string[] = [];
  await respond(chat, steps);
  assert.deepEqual(steps.map((step) => step.split(":")[0]), ["k1", "k1 done"]);
  assert.equal(chat.history.length, 3);
  chat.addToolResults([{ id: "c1", ...RESULT }]);
  await respond(chat);
  assert.deepEqual(chat.history.map((item: any) => item.id), ["k2"]);
  assert.equal(requests[0].context_management[0].type, "compaction");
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

test("Local: replaces a chat that is almost too long with notes", async (t) => {
  const answer = (content: string) => ({ status: 200, body: { choices: [{ message: { content } }] } });
  const { url, requests } = await fakeServer(t, [
    [call(0, "a", "look", "{}"), chunk({}, "stop")],
    answer("<think>hm</think>The mug is called Mug."),
    [chunk({ content: "Done" }, "stop")],
    { status: 500, body: {} },
    [chunk({ content: "Still here" }, "stop")],
  ]);
  const chat = new LocalChat(options(url, "m"));
  chat.addUserMessage("Make a mug");
  const steps: string[] = [];
  await respond(chat, steps);
  chat.addToolResults([{ id: "a", text: `START${"x".repeat(80_000)}END`, pictures: RESULT.pictures }]);
  assert.equal(steps.length, 0);
  assert.equal((await respond(chat, steps)).text, "Done");
  assert.equal(steps.length, 2);

  // The request for notes fits, and has no tools or pictures.
  const asked = JSON.stringify(requests[1]);
  assert.ok(asked.length < 10_000 && !requests[1].tools && !asked.includes("QUJD"));
  assert.match(asked, /User: Make a mug[^]*Assistant used look[^]*START[^]*END/);
  const { messages } = requests[2];
  assert.deepEqual(messages.map((m: any) => m.role), ["system", "user"]);
  assert.match(messages[1].content[0].text, /The mug is called Mug\.[^]*word for word[^]*Make a mug$/);
  assert.ok(!JSON.stringify(messages).includes("hm</think>"));

  // If the notes cannot be made, nothing is lost and it can be tried again.
  chat.addUserMessage("y".repeat(80_000));
  const before = structuredClone(chat.history);
  await assert.rejects(respond(chat));
  assert.deepEqual(chat.history, before);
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
  const noWeb = { status: 400, message: "Web search is not enabled for this organization." };
  assert.match(explainError("claude", noWeb), /Turn off "Let it use the web"/);
  const offline = await checkLocalModel("http://127.0.0.1:9/v1", "", "m").catch((error: unknown) => explainError("local", error));
  assert.match(offline as string, /Could not reach the model server/);
});
