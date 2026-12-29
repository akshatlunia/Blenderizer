// OpenAI, through the Responses API.
import OpenAI from "openai";
import { COMPACTING, type ChatModel, type ChatOptions, type ModelList, type ToolResult, type Turn, type Watcher, parseJson, sourceLink } from "./types.ts";

type Item = OpenAI.Responses.ResponseInputItem;

const DEFAULT_MODEL = "gpt-6.2-sol";
/** Tokens at which OpenAI summarises the older messages. */
const COMPACT_AT = 150_000;

function createClient(apiKey: string, baseURL = "https://api.openai.com/v1"): OpenAI {
  // Everything is explicit so that environment variables cannot redirect the key.
  return new OpenAI({ apiKey, baseURL, organization: null, project: null });
}

/** The account's list also has speech, image and older models, and dated copies. */
function isSupported(id: string): boolean {
  const major = Number(id.match(/^gpt-(\d+)/)?.[1] ?? 0);
  return major >= 5 && !/audio|realtime|image|transcribe|tts|search|chat|oss|live|\d{4}-\d{2}-\d{2}/.test(id);
}

export async function listOpenAIModels(apiKey: string, baseURL?: string): Promise<ModelList> {
  const found: OpenAI.Model[] = [];
  for await (const model of createClient(apiKey, baseURL).models.list()) if (isSupported(model.id)) found.push(model);
  const models = found.sort((a, b) => b.created - a.created).map((model) => model.id);
  return { models, suggested: models.includes(DEFAULT_MODEL) ? DEFAULT_MODEL : models[0] };
}

/** What the chat shows about a finished search. */
function describeSearch({ action }: OpenAI.Responses.ResponseFunctionWebSearch): string {
  if (action?.type === "open_page") return `Read ${action.url ?? "a page"}`;
  if (action?.type === "find_in_page") return `Looked for "${action.pattern}" in ${action.url}`;
  const queries = action?.queries ?? (action?.query ? [action.query] : []);
  const sources = (action?.sources ?? []).flatMap((source) => source.url ?? []);
  return [queries.map((query) => `Searched for "${query}"`).join("\n"), sources.join("\n")].filter(Boolean).join("\n\n");
}

export class OpenAIChat implements ChatModel {
  readonly #client: OpenAI;
  readonly #options: ChatOptions;
  readonly #input: Item[];
  readonly #cacheKey = crypto.randomUUID();

  constructor(options: ChatOptions) {
    this.#options = options;
    this.#client = createClient(options.apiKey, options.baseURL);
    this.#input = [...((options.history as Item[]) ?? [])];
  }

  get history(): unknown[] {
    return this.#input;
  }

  addUserMessage(text: string): void {
    this.#input.push({ role: "user", content: text });
  }

  addToolResults(results: ToolResult[]): void {
    for (const { id, text, pictures = [] } of results) {
      this.#input.push({
        type: "function_call_output",
        call_id: id,
        output: [
          { type: "input_text", text: text || "(no output)" },
          ...pictures.map(({ mediaType, data }) => ({
            type: "input_image" as const,
            image_url: `data:${mediaType};base64,${data}`,
          })),
        ],
      });
    }
  }

  async respond(watch: Watcher, signal: AbortSignal): Promise<Turn> {
    const { model, system, tools, web } = this.#options;
    const stream = await this.#client.responses.create(
      {
        model,
        instructions: system,
        input: this.#input,
        tools: [
          ...tools.map(({ name, description, schema }) => ({
            type: "function" as const,
            name,
            description,
            parameters: schema,
            strict: false, // the agent checks inputs itself
          })),
          // Without a location, OpenAI assumes the United States.
          ...(web ? [{ type: "web_search" as const, user_location: { type: "approximate" as const } }] : []),
        ],
        // OpenAI keeps no copy, so its reasoning has to be sent back each time.
        store: false,
        context_management: [{ type: "compaction", compact_threshold: COMPACT_AT }],
        include: ["reasoning.encrypted_content", ...(web ? ["web_search_call.action.sources" as const] : [])],
        prompt_cache_key: this.#cacheKey,
        stream: true,
      },
      { signal },
    );
    let written = false;
    let part = ""; // text of the current part
    for await (const event of stream) {
      switch (event.type) {
        case "response.content_part.added":
          if (written) watch.text("\n\n");
          part = "";
          break;
        case "response.output_item.added":
          if (event.item.type === "web_search_call") watch.step(event.item.id, "Searching the web");
          if (event.item.type === "compaction") watch.step(event.item.id, COMPACTING.label);
          break;
        case "response.output_item.done":
          if (event.item.type === "compaction") watch.stepDone(event.item.id, false, COMPACTING.done);
          if (event.item.type === "web_search_call") {
            watch.stepDone(event.item.id, event.item.status === "failed", describeSearch(event.item));
          }
          break;
        case "response.content_part.done": {
          // The model normally writes its links itself. Add any it left out.
          const notes = event.part.type === "output_text" ? event.part.annotations : [];
          const urls = notes.flatMap((note) => (note.type === "url_citation" ? note.url : []));
          for (const url of new Set(urls)) if (!part.includes(url)) watch.text(sourceLink(url));
          break;
        }
        case "response.output_text.delta":
        case "response.refusal.delta":
          watch.text(event.delta);
          part += event.delta;
          written = true;
          break;
        case "response.completed":
          return this.#finish(event.response.output);
        case "response.incomplete":
          return {
            toolCalls: [],
            stop: event.response.incomplete_details?.reason === "content_filter" ? "refused" : "length",
          };
        case "response.failed":
          throw new Error(event.response.error?.message ?? "OpenAI could not finish the reply.");
        case "error":
          throw new Error(event.message);
      }
    }
    signal.throwIfAborted();
    throw new Error("The connection to OpenAI ended before the reply was complete.");
  }

  /** OpenAI does not need what came before its latest summary, except calls that still wait for a result. */
  #dropSummarised(): void {
    const latest = this.#input.findLastIndex((item) => item.type === "compaction");
    const older = this.#input.slice(0, Math.max(latest, 0));
    const answered = new Set(older.flatMap((item) => (item.type === "function_call_output" ? item.call_id : [])));
    if (older.every((item) => item.type !== "function_call" || answered.has(item.call_id))) this.#input.splice(0, older.length);
  }

  #finish(output: OpenAI.Responses.ResponseOutputItem[]): Turn {
    this.#input.push(...(output as Item[]));
    this.#dropSummarised();
    const toolCalls = output
      .filter((item) => item.type === "function_call")
      .map((item) => ({ id: item.call_id, name: item.name, input: parseJson(item.arguments) }));
    return { toolCalls, stop: toolCalls.length ? "tools" : "done" };
  }
}
