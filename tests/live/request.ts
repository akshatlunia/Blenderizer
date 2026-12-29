// Sends one real request to a real model, working in a real Blender, and saves
// pictures of the result. Costs money with Claude and OpenAI.
//
//   node tests/live/request.ts <claude|openai|local> <model> <output folder> [request]
//
// Set BLENDERIZER_TEST_KEY to the API key, or BLENDERIZER_TEST_URL for a local server.
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { Agent } from "../../src/agent/agent.ts";
import { systemPrompt } from "../../src/agent/prompt.ts";
import { toolSpec, usableTools } from "../../src/agent/tools.ts";
import { createChat } from "../../src/llm/index.ts";
import { checkLocalModel } from "../../src/llm/local.ts";
import type { ProviderId } from "../../src/shared.ts";
import { openTestBlender } from "../blender/test-blender.ts";

const [provider, model, folder, request = "Make me a coffee mug"] = process.argv.slice(2);
if (!provider || !model || !folder) throw new Error("Usage: request.ts <claude|openai|local> <model> <output folder> [request]");
const output = resolve(folder);
await mkdir(output, { recursive: true });
const apiKey = process.env.BLENDERIZER_TEST_KEY ?? "";
const baseURL = process.env.BLENDERIZER_TEST_URL;

const abilities = provider === "local" ? await checkLocalModel(baseURL!, apiKey, model) : { tools: true, images: true };
console.log("Abilities:", abilities);

const blender = await openTestBlender();
const started = Date.now();
const log: string[] = [];
const say = (text: string) => (process.stdout.write(text), log.push(text));
const time = () => `[${((Date.now() - started) / 1000).toFixed(0)} s]`;
try {
  const usable = usableTools({ sight: abilities.images, web: null });
  let pictures = 0;
  const agent = new Agent({
    model: createChat(provider as ProviderId, {
      apiKey,
      model,
      system: systemPrompt({ blenderVersion: blender.session.blenderVersion, canSee: abilities.images, web: false, recipes: provider === "local" }),
      tools: usable.map(toolSpec),
      ...(baseURL && { baseURL }),
    }),
    tools: usable,
    web: null,
    exportModel: async () => null,
    checkpoint() {},
    blender: () => (blender.client.closed ? null : blender.client),
    picturePath: (extension) => join(output, `seen-${String(++pictures).padStart(2, "0")}.${extension}`),
    async approve(reasons) {
      say(`\n${time()} DECLINED: ${reasons.join("; ")}\n`);
      return false;
    },
    emit(event) {
      if (event.type === "text") say(event.text);
      else if (event.type === "step") say(`\n${time()} STEP ${event.label}\n${event.code ? `${event.code}\n` : ""}`);
      else if (event.type === "step-done") say(`${time()} ${event.failed ? "FAILED" : "ok"}: ${event.detail.slice(0, 800)}\n`);
      else say(`\n${time()} NOTICE ${event.text}\n`);
    },
  });
  await agent.run(request, AbortSignal.timeout(20 * 60_000));
  say(`\n${time()} finished\n`);
} finally {
  if (!blender.client.closed) {
    await blender.client.viewModel({
      shading: "material",
      shots: [
        { angle: "perspective", path: join(output, "final-perspective.jpg") },
        { angle: [35, 60], path: join(output, "final-above.jpg") },
      ],
    }).catch(console.error);
  }
  await blender.close();
  await writeFile(join(output, "log.txt"), log.join(""));
}
