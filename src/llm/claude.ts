// Claude, through the Messages API.
import Anthropic from "@anthropic-ai/sdk";
import { COMPACTING, type ChatModel, type ChatOptions, type ModelList, type ToolCall, type ToolResult, type Turn, type Watcher, parseJson, sourceLink } from "./types.ts";

type Block = Anthropic.Beta.BetaContentBlock;

const DEFAULT_MODEL = "claude-opus-5-6";
const MAX_TOKENS = 64_000;
/** Tokens at which Claude summarises the older messages. Its models hold 1M, but long chats cost more and work less well. */
const COMPACT_AT = 260_000;
/** Haiku costs several times more above 100,000. */
const COMPACT_AT_SMALL = 90_000;
/** A long web search is delivered in parts. */
const MAX_PARTS = 8;

/** Called directly, so that the chat can show each search and page. */
const WEB_TOOLS: Anthropic.Beta.BetaToolUnion[] = [
  { type: "web_search_20260318", name: "web_search", allowed_callers: ["direct"], max_uses: 8 },
  { type: "web_fetch_20260318", name: "web_fetch", allowed_callers: ["direct"], max_uses: 8, max_content_tokens: 20_000 },
];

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
 * If another model took over partway, the first model's thinking and
 * unanswered tool calls must not be sent back.
 */
export function withoutAbandonedBlocks(content: Block[]): Block[] {
  const handover = content.findLastIndex((block) => block.type === "fallback");
  const isResult = (block: Block) => block.type === "web_search_tool_result" || block.type === "web_fetch_tool_result";
  const answered = new Set(content.filter(isResult).map((block) => (block as { tool_use_id: string }).tool_use_id));
  return content.filter(
    (block, i) =>
      i >= handover ||
      block.type === "text" ||
      block.type === "fallback" ||
      block.type === "compaction" ||
      isResult(block) ||
      (block.type === "server_tool_use" && answered.has(block.id)),
  );
}

/** What the chat shows about a finished search or page. */
function describeWebResult(block: Block): { failed: boolean; detail: string } | null {
  if (block.type === "web_search_tool_result") {
    if (!Array.isArray(block.content)) return { failed: true, detail: `The search did not work (${block.content.error_code}).` };
    return { failed: false, detail: block.content.map(({ title, url }) => `${title}\n${url}`).join("\n\n") || "Nothing found." };
  }
  if (block.type === "web_fetch_tool_result") {
    const { content } = block;
    if (content.type !== "web_fetch_result") return { failed: true, detail: `The page could not be read (${content.error_code}).` };
    return { failed: false, detail: [content.content.title, content.url].filter(Boolean).join("\n") };
  }
  return null;
}

export class ClaudeChat implements ChatModel {
  readonly #client: Anthropic;
  readonly #options: ChatOptions;
  readonly #messages: Anthropic.Beta.BetaMessageParam[];

  constructor(options: ChatOptions) {
    this.#options = options;
    this.#client = createClient(options.apiKey, options.baseURL);
    this.#messages = [...((options.history as Anthropic.Beta.BetaMessageParam[]) ?? [])];
  }

  get history(): unknown[] {
    return this.#messages;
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

  async respond(watch: Watcher, signal: AbortSignal): Promise<Turn> {
    const before = this.#messages.length;
    try {
      for (let part = 0; part < MAX_PARTS; part++) {
        const turn = this.#finish(await this.#request(watch, signal));
        if (turn?.stop === "refused") this.#messages.length = before;
        if (turn && turn.stop !== "refused") this.#dropSummarised();
        if (turn) return turn;
      }
      throw new Error("The web search went on for too long. Try asking for something more specific.");
    } catch (error) {
      this.#messages.length = before; // an unfinished reply cannot be built on
      throw error;
    }
  }

  async #request(watch: Watcher, signal: AbortSignal): Promise<Anthropic.Beta.BetaMessage> {
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.#stream(watch, signal);
      } catch (error) {
        // The SDK throws a plain error when a tool input is not readable JSON
        // or the connection drops partway. Nothing was added, so ask again.
        if (error instanceof Anthropic.APIError || signal.aborted || attempt === 3) throw error;
      }
    }
  }

  async #stream(watch: Watcher, signal: AbortSignal): Promise<Anthropic.Beta.BetaMessage> {
    const { model, system, tools, web } = this.#options;
    const small = model.startsWith("claude-haiku"); // lacks the two beta features
    const stream = this.#client.beta.messages.stream(
      {
        model,
        max_tokens: MAX_TOKENS,
        system,
        messages: this.#messages,
        tools: [
          ...tools.map(({ name, description, schema }) => ({
            name,
            description,
            input_schema: schema as Anthropic.Beta.BetaTool.InputSchema,
            eager_input_streaming: true,
          })),
          ...(web ? WEB_TOOLS : []),
        ],
        cache_control: { type: "ephemeral" },
        output_config: { effort: "medium" },
        context_management: {
          edits: [{ type: "compact_20260112", trigger: { type: "input_tokens", value: small ? COMPACT_AT_SMALL : COMPACT_AT } }],
        },
        betas: ["compact-2026-01-12"],
        ...(!small && {
          betas: ["compact-2026-01-12", "server-side-fallback-2026-07-01", "thinking-display-updates-2026-08-18"],
          // If a safety check declines a request, another Claude model answers it.
          fallbacks: "default" as const,
          // Notes written between tool calls arrive as thinking blocks.
          thinking: { type: "adaptive" as const, display: "updates" as const },
        }),
      },
      { signal },
    );
    let written = false; // anything at all
    let gap = false; // the next text starts a new paragraph
    let block: Block | undefined;
    let json = "";
    let sources: string[] = [];
    let lastCited = "";
    for await (const event of stream) {
      if (event.type === "content_block_start") {
        // Text with sources arrives as several blocks that belong together.
        if (event.content_block.type !== "text" || block?.type !== "text") gap = written;
        block = event.content_block;
        json = "";
        sources = [];
        if (block.type === "compaction") watch.step(`compaction-${event.index}`, COMPACTING.label);
        const result = describeWebResult(block);
        if (result) watch.stepDone((block as { tool_use_id: string }).tool_use_id, result.failed, result.detail);
      } else if (event.type === "content_block_delta") {
        const { delta } = event;
        // The summary is not shown, because it is written for the model.
        if (delta.type === "compaction_delta") {
          watch.stepDone(`compaction-${event.index}`, !delta.content, delta.content ? COMPACTING.done : COMPACTING.failed);
        }
        if (delta.type === "input_json_delta") json += delta.partial_json;
        if (delta.type === "citations_delta" && "url" in delta.citation && delta.citation.url) sources.push(delta.citation.url);
        const text = delta.type === "text_delta" ? delta.text : delta.type === "thinking_delta" ? delta.thinking : "";
        if (!text) continue;
        watch.text(gap ? `\n\n${text}` : text);
        written = true;
        gap = false;
      } else if (event.type === "content_block_stop") {
        if (block?.type === "server_tool_use") {
          const { query, url } = (parseJson(json) ?? {}) as { query?: string; url?: string };
          watch.step(block.id, query ? `Searching the web for "${query}"` : `Reading ${url ?? "a web page"}`);
        }
        const cited = [...new Set(sources)];
        if (cited.length && cited.join() !== lastCited) watch.text(cited.map(sourceLink).join(""));
        if (cited.length) lastCited = cited.join();
      }
    }
    return stream.finalMessage();
  }

  /** Claude ignores everything before its latest summary, so there is no need to keep sending it. */
  #dropSummarised(): void {
    const latest = this.#messages.findLastIndex(
      ({ content }) => Array.isArray(content) && content.some((block) => block.type === "compaction" && block.content),
    );
    if (latest > 0) this.#messages.splice(0, latest);
  }

  /** Adds the reply to the history. Null means that the rest of it is still to come. */
  #finish(message: Anthropic.Beta.BetaMessage): Turn | null {
    if (message.stop_reason === "refusal") return { toolCalls: [], stop: "refused" };
    const content = withoutAbandonedBlocks(message.content);
    if (content.length) {
      this.#messages.push({ role: "assistant", content: content as Anthropic.Beta.BetaContentBlockParam[] });
    }
    const toolCalls: ToolCall[] = content
      .filter((block) => block.type === "tool_use")
      .map(({ id, name, input }) => ({ id, name, input }));
    if (message.stop_reason === "pause_turn") return null;
    if (message.stop_reason === "tool_use") return { toolCalls, stop: "tools" };
    return { toolCalls, stop: message.stop_reason === "end_turn" ? "done" : "length" };
  }
}
