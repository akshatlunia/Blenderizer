// The loop, with a scripted model and a stand-in for Blender.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Agent, type AgentEvent } from "../../src/agent/agent.ts";
import { tools } from "../../src/agent/tools.ts";
import { type BlenderClient, BridgeError } from "../../src/blender/client.ts";
import type { ToolResult, Turn } from "../../src/llm/types.ts";

const script = (code: string, id = "1") => ({ id, name: "run_python", input: { explanation: "Adding a part", code } });
const DONE: Turn = { toolCalls: [], stop: "done" };

function setup(turns: Turn[], runPython: (code: string) => Promise<object>, allow = false) {
  const events: AgentEvent[] = [];
  const results: ToolResult[][] = [];
  const asked: string[][] = [];
  const agent = new Agent({
    tools,
    model: {
      history: [],
      addUserMessage() {},
      addToolResults: (r) => void results.push(r),
      respond: async () => turns.shift() ?? DONE,
    },
    blender: () => ({ runPython }) as unknown as BlenderClient,
    picturePath: () => "",
    exportModel: async () => null,
    web: null,
    checkpoint() {},
    approve: async (reasons) => (asked.push(reasons), allow),
    emit: (event) => void events.push(event),
  });
  const abort = new AbortController();
  return { events, results, asked, abort, run: () => agent.run("go", abort.signal) };
}

test("runs scripts in order and returns their results", async () => {
  const ran: string[] = [];
  const { run, results, events } = setup(
    [{ toolCalls: [script("a", "1"), script("b", "2")], stop: "tools" }],
    async (code) => (ran.push(code), code === "a" ? { ok: true, output: "hi", result: 3 } : { ok: false, output: "", error: "Boom", rolledBack: true }),
  );
  await run();
  assert.deepEqual(ran, ["a", "b"]);
  assert.match(results[0]![0]!.text, /hi[^]*result = 3/);
  assert.match(results[0]![1]!.text, /undone[^]*Boom/);
  assert.equal(results[0]![1]!.failed, true);
  assert.deepEqual(events.map((e) => e.type), ["step", "step-done", "step", "step-done"]);
});

test("does not run scripts from a reply that was cut off", async () => {
  const { run, results } = setup([{ toolCalls: [script("half")], stop: "length" }], () => assert.fail("must not run"));
  await run();
  assert.match(results[0]![0]!.text, /cut off/);
});

test("reports invalid input and unknown tools to the model", async () => {
  const calls = [
    { id: "1", name: "run_python", input: undefined },
    { id: "2", name: "run_python", input: { code: 5 } },
    { id: "3", name: "fly", input: {} },
  ];
  const { run, results } = setup([{ toolCalls: calls, stop: "tools" }], () => assert.fail("must not run"));
  await run();
  assert.equal(results[0]!.length, 3);
  assert.match(results[0]![1]!.text, /explanation[^]*code/);
  assert.match(results[0]![2]!.text, /no tool called "fly"/);
});

test("does not run a script the user refuses", async () => {
  const { run, results, asked } = setup([{ toolCalls: [script("import os")], stop: "tools" }], () => assert.fail("must not run"));
  await run();
  assert.equal(asked.length, 1);
  assert.match(results[0]![0]!.text, /did not allow/);
});

test("does not ask about modules that do not exist", async () => {
  const { run, results, asked } = setup([{ toolCalls: [script("import bmath")], stop: "tools" }], async (code) => {
    assert.match(code, /find_spec/);
    return { ok: true, output: "", result: ["bmath"] };
  });
  await run();
  assert.equal(asked.length, 0);
  assert.match(results[0]![0]!.text, /no Python module called bmath/);
});

test("Stop ends at once and still answers every call", async () => {
  const { run, results, abort } = setup(
    [{ toolCalls: [script("slow", "1"), script("never", "2")], stop: "tools" }],
    (code) => (code === "slow" ? new Promise(() => abort.abort()) : assert.fail("must not run")),
  );
  await assert.rejects(run());
  assert.deepEqual(results[0]!.map((r) => r.id), ["1", "2"]);
});

test("stops when Blender goes away", async () => {
  const { run, results, events } = setup([{ toolCalls: [script("a", "1"), script("b", "2")], stop: "tools" }], async () => {
    throw new BridgeError("closed", "The connection to Blender closed.");
  });
  await run();
  assert.equal(results[0]!.length, 2);
  assert.match((events.at(-1) as { text: string }).text, /connection to Blender was lost/);
});

test("pauses a model that never finishes", async () => {
  const endless = Array.from({ length: 100 }, (): Turn => ({ toolCalls: [script("a")], stop: "tools" }));
  const { run, results, events } = setup(endless, async () => ({ ok: true, output: "" }));
  await run();
  assert.equal(results.length, 60);
  assert.match((events.at(-1) as { text: string }).text, /Paused/);
});
