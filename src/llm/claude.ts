// Claude, through the Messages API.
import Anthropic from "@anthropic-ai/sdk";
import type { ChatModel, ChatOptions, ModelList, ToolCall, ToolResult, Turn } from "./types.ts";

type Block = Anthropic.Beta.BetaContentBlock;

const DEFAULT_MODEL = "claude-opus-5-6";
const MAX_TOKENS = 64_000;

function createClient(apiKey: string, baseURL = "https://api.anthropic.com"): Anthropic {
  // Everything is explicit so that environment variables cannot redirect the key.
  return new Anthropic({ apiKey, authToken: null, baseURL });
}

/** Older models need different request settings, so they are not offered. */
function isSupported(id: string): boolean {
  const version = id.match(/^claude-[a-z]+-(\d+)(?:-(\d{1,2}))?$/);
  if (!version) return false;
  const [major, minor] = [Number(version[1]), Number(version[2] ?? 0)];
  return major > 5 || (major === 5 && minor >= 1);
}

export async function listClaudeModels(apiKey: string, baseURL?: string): Promise<ModelList> {
  const models: string[] = [];
  for await (const { id } of createClient(apiKey, baseURL).models.list()) {
    if (isSupported(id)) models.push(id);
  }
  return { models, suggested: models.includes(DEFAULT_MODEL) ? DEFAULT_MODEL : models[0] };
}

/**
 * If another model took over partway, the first model's thinking and tool
 * calls must not be sent back.
 */
export function withoutAbandonedBlocks(content: Block[]): Block[] {
  const handover = content.findLastIndex((block) => block.type === "fallback");
  return content.filter((block, i) => i >= handover || block.type === "text" || block.type === "fallback");
}

export class ClaudeChat implements ChatModel {
  readonly #client: Anthropic;
  readonly #options: ChatOptions;
  readonly #messages: Anthropic.Beta.BetaMessageParam[] = [];

  constructor(options: ChatOptions) {
    this.#options = options;
    this.#client = createClient(options.apiKey, options.baseURL);
  }

  addUserMessage(text: string): void {
    this.#messages.push({ role: "user", content: text });
  }

  addToolResults(results: ToolResult[]): void {
    this.#messages.push({
      role: "user",
      content: results.map(({ id, text, pictures = [], failed }) => ({
        type: "tool_result" as const,
        tool_use_id: id,
        is_error: failed,
        content: [
          { type: "text" as const, text: text || "(no output)" },
          ...pictures.map(({ mediaType, data }) => ({
            type: "image" as const,
            source: { type: "base64" as const, media_type: mediaType, data },
          })),
        ],
      })),
    });
  }

  async respond(onText: (text: string) => void, signal: AbortSignal): Promise<Turn> {
    for (let attempt = 1; ; attempt++) {
      try {
        return this.#finish(await this.#stream(onText, signal));
      } catch (error) {
        // The SDK throws a plain error when a tool input is not readable JSON
        // or the connection drops partway. Nothing was added, so ask again.
        if (error instanceof Anthropic.APIError || signal.aborted || attempt === 3) throw error;
      }
    }
  }

  async #stream(onText: (text: string) => void, signal: AbortSignal): Promise<Anthropic.Beta.BetaMessage> {
    const { model, system, tools } = this.#options;
    const small = model.startsWith("claude-haiku"); // lacks the two beta features
    const stream = this.#client.beta.messages.stream(
      {
        model,
        max_tokens: MAX_TOKENS,
        system,
        messages: this.#messages,
        tools: tools.map(({ name, description, schema }) => ({
          name,
          description,
          input_schema: schema as Anthropic.Beta.BetaTool.InputSchema,
          eager_input_streaming: true,
        })),
        cache_control: { type: "ephemeral" },
        output_config: { effort: "medium" },
        ...(!small && {
          betas: ["server-side-fallback-2026-07-01", "thinking-display-updates-2026-08-18"],
          // If a safety check declines a request, another Claude model answers it.
          fallbacks: "default" as const,
          // Notes written between tool calls arrive as thinking blocks.
          thinking: { type: "adaptive" as const, display: "updates" as const },
        }),
      },
      { signal },
    );
    let written = false; // anything at all
    let blockWritten = false; // in this block
    for await (const event of stream) {
      if (event.type === "content_block_start") blockWritten = false;
      if (event.type !== "content_block_delta") continue;
      const { delta } = event;
      const text = delta.type === "text_delta" ? delta.text : delta.type === "thinking_delta" ? delta.thinking : "";
      if (!text) continue;
      onText(written && !blockWritten ? `\n\n${text}` : text);
      written = blockWritten = true;
    }
    return stream.finalMessage();
  }

  #finish(message: Anthropic.Beta.BetaMessage): Turn {
    if (message.stop_reason === "refusal") return { toolCalls: [], stop: "refused" };
    const content = withoutAbandonedBlocks(message.content);
    if (content.length) {
      this.#messages.push({ role: "assistant", content: content as Anthropic.Beta.BetaContentBlockParam[] });
    }
    const toolCalls: ToolCall[] = content
      .filter((block) => block.type === "tool_use")
      .map(({ id, name, input }) => ({ id, name, input }));
    if (message.stop_reason === "tool_use") return { toolCalls, stop: "tools" };
    return { toolCalls, stop: message.stop_reason === "end_turn" ? "done" : "length" };
  }
}
