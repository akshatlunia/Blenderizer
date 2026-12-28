// The loop: ask the model, run the tools it chose, send back the results.
import { type BlenderClient, BridgeError } from "../blender/client.ts";
import type { ChatModel, Picture, ToolCall, ToolResult } from "../llm/types.ts";
import type { Tool, ToolContext } from "./tools.ts";

/** Replies per request, so that a confused model cannot spend without limit. */
const MAX_TURNS = 60;

export type AgentEvent =
  | { type: "text"; text: string }
  | { type: "step"; id: string; label: string; code: string | null }
  | { type: "step-done"; id: string; failed: boolean; detail: string; pictures: Picture[] }
  | { type: "notice"; text: string };

export interface AgentOptions {
  model: ChatModel;
  tools: Tool[];
  /** The current connection, or null. */
  blender(): BlenderClient | null;
  picturePath: ToolContext["picturePath"];
  approve(reasons: string[], code: string, signal: AbortSignal): Promise<boolean>;
  emit(event: AgentEvent): void;
}

export class Agent {
  readonly #options: AgentOptions;
  #steps = 0;

  constructor(options: AgentOptions) {
    this.#options = options;
  }

  /** Works on one request until it is done. Throws if the model cannot be reached. */
  async run(request: string, signal: AbortSignal): Promise<void> {
    const { model, emit } = this.#options;
    model.addUserMessage(request);
    for (let turn = 0; turn < MAX_TURNS; turn++) {
      const { toolCalls, stop } = await model.respond((text) => emit({ type: "text", text }), signal);
      let lost = false;
      if (toolCalls.length) {
        const results: ToolResult[] = [];
        // In order and one at a time, because each step builds on the last.
        // Every call gets a result, even if it did not run: the APIs insist.
        for (const call of toolCalls) {
          if (signal.aborted) results.push(notRun(call, "The user pressed Stop, so this did not run."));
          else if (lost) results.push(notRun(call, "Blender is not connected, so this did not run."));
          else if (stop !== "tools") results.push(notRun(call, "Your reply was cut off, so this did not run. Use shorter steps."));
          else {
            const { result, disconnected } = await this.#runTool(call, signal);
            results.push(result);
            lost = disconnected;
          }
        }
        model.addToolResults(results);
      }
      signal.throwIfAborted();
      if (lost) return emit({ type: "notice", text: "The connection to Blender was lost. Open Blender again, then tell me to continue." });
      if (stop === "refused") {
        return emit({ type: "notice", text: "The AI provider's safety check stopped this reply. Try wording the request differently." });
      }
      if (stop === "length" && !toolCalls.length) {
        return emit({ type: "notice", text: "The reply reached its length limit. Say \"continue\" to go on, or start a new chat." });
      }
      if (!toolCalls.length) return;
    }
    emit({ type: "notice", text: `Paused after ${MAX_TURNS} rounds of work. Say "continue" to go on.` });
  }

  async #runTool(call: ToolCall, signal: AbortSignal): Promise<{ result: ToolResult; disconnected: boolean }> {
    const { tools, emit, picturePath, approve } = this.#options;
    const fail = (text: string, disconnected = false) => ({ result: { id: call.id, text, failed: true }, disconnected });

    const tool = tools.find(({ name }) => name === call.name);
    if (!tool) return fail(`There is no tool called "${call.name}". The tools are: ${tools.map((t) => t.name).join(", ")}.`);
    const parsed = tool.schema.safeParse(call.input);
    if (!parsed.success) {
      const problems = parsed.error.issues.map((issue) => `${issue.path.join(".") || "input"}: ${issue.message}`);
      return fail(`The input was not valid, so nothing ran. ${problems.join("; ")}`);
    }

    const id = String(++this.#steps);
    emit({ type: "step", id, label: tool.label(parsed.data), code: tool.code?.(parsed.data) ?? null });
    const finish = (failed: boolean, detail: string, pictures: Picture[] = []) =>
      emit({ type: "step-done", id, failed, detail, pictures });
    try {
      const blender = this.#options.blender();
      if (!blender) throw new BridgeError("closed", "Not connected to Blender.");
      const output = await untilStopped(
        tool.run(parsed.data, { blender, picturePath, approve: (reasons, code) => approve(reasons, code, signal) }),
        signal,
      );
      finish(!!output.failed, output.text, output.pictures);
      return { result: { id: call.id, ...output }, disconnected: false };
    } catch (error) {
      const message = signal.aborted
        ? "The user pressed Stop. Blender may still have finished this step."
        : (error as Error).message;
      finish(true, message);
      return fail(message, error instanceof BridgeError && error.code === "closed");
    }
  }
}

const notRun = (call: ToolCall, text: string): ToolResult => ({ id: call.id, text, failed: true });

/** Blender cannot be interrupted, but the user should not have to wait for it. */
async function untilStopped<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  work.catch(() => {}); // may still fail after we stop listening
  let stop!: () => void;
  const stopped = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([work, stopped]);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}
