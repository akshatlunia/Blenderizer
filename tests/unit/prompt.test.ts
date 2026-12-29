import assert from "node:assert/strict";
import { test } from "node:test";
import { systemPrompt } from "../../src/agent/prompt.ts";
import { tools, usableTools } from "../../src/agent/tools.ts";

const prompt = (canSee: boolean, web: boolean) => systemPrompt({ blenderVersion: "5.3", canSee, web, recipes: false });

test("the instructions name every Blender tool the model has, and none it lacks", () => {
  for (const sight of [true, false]) {
    const usable = usableTools({ sight, web: null }).map(({ name }) => name);
    const text = prompt(sight, false);
    for (const { name } of tools) assert.equal(text.includes(name), usable.includes(name), `${name}, sight: ${sight}`);
  }
});

test("the web is mentioned only when it is allowed", () => {
  assert.match(prompt(true, true), /web tools/);
  assert.doesNotMatch(prompt(true, false), /\bweb\b/i);
});
