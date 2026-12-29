// A model on the user's own computer or network, through any server with an
// OpenAI-compatible /v1/chat/completions: Ollama, LM Studio, llama.cpp, vLLM.
import OpenAI from "openai";
import { type ChatModel, type ChatOptions, type ModelList, type ToolResult, type Turn, type Watcher, parseJson } from "./types.ts";

type Message = OpenAI.ChatCompletionMessageParam;
type Part = OpenAI.ChatCompletionContentPart;

const THIRTY_MINUTES = 30 * 60_000; // loading a large model is slow

export interface LocalAbilities {
  tools: boolean;
  images: boolean;
  /** Tokens the model can hold, if the server says so. */
  context: number | undefined;
}

/** Accepts "localhost:11434" and adds what is missing. */
export function normalizeUrl(text: string): string {
  const url = new URL(/^https?:\/\//i.test(text.trim()) ? text.trim() : `http://${text.trim()}`);
  if (url.pathname === "/") url.pathname = "/v1";
  return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
}

function createClient(baseURL: string | undefined, apiKey: string): OpenAI {
  if (!baseURL) throw new Error("Enter the address of your model server.");
  const key = apiKey || "none"; // the SDK insists on one; most local servers ignore it
  return new OpenAI({ apiKey: key, baseURL, organization: null, project: null, timeout: THIRTY_MINUTES });
}

export async function listLocalModels(baseURL: string, apiKey: string): Promise<ModelList> {
  const models: string[] = [];
  for await (const { id } of createClient(baseURL, apiKey).models.list({ timeout: 10_000, maxRetries: 0 })) {
    if (!/embed/i.test(id)) models.push(id);
  }
  return { models, suggested: models[0] };
}

// 224 x 224, left half yellow and right half blue.
const TEST_PICTURE = "iVBORw0KGgoAAAANSUhEUgAAAOAAAADgCAIAAACVT/22AAACdUlEQVR42u3SQQkAAAgEsAtm/xZm0RJ+hMEiLNPhUGq4pJSgggqKoIIKiqCCCoqgggoqKIIKKiiCCiooggoqqKBKCSqooAgqqKAIKqigCCqooIIiqKCCIqiggiKooIIKapWgggqKoIIKiqCCCoqgggoqKIIKKiiCCiooggoqqKBWCSqooAgqqKAIKqigCCqooIIiqKCCIqiggiKooIIKiqCCCoqgggqKoIIKiqCCCiooggoqKIIKKiiCCiqooAgqqKAIKqigCCqooAgqqKCCIqiggiKooIIiqKCCCoqgggqKoIIKiqCCCoqgggoqKIIKKiiCCiooggoqqKAIKqigCCqooAgqqKAIKqiggiKooIIiqKCCIqigggqKoIIKiqCCCoqgggqKoIIKKiiCCiooggoqKIIKKqigCCqooAgqqKAIKqigCCqooIIiqKCCIqiggiKooIIKiqCCCoqgggqKoIIKiqCCCiooggoqKIIKKiiCCiqooAgqqKAIKqigCCqooAgqqKCCIqiggiKooIIiqKCCCoqgggqKoIIKiqCCCoqgggoqKIIKKiiCCiooggoqqKAIKqigCCqooAgqqKAIKqiggiKooIIiqKCCIqigggqKoIIKiqCCCoqgggqKoIIKKiiCCiooggoqKIIKKqigCCqooAgqqKAIKqigCCqooIIiqKCCIqiggiKooIIKiqCCCoqgggqKoIIKiqCCCiooggoqKIIKKiiCCiqooAgqqKAIKqigCCqooAgqqKCCIqiggiKooIIiqKCCCoqgggqKoIIKiqCCCoqgggoqKIIKKiiCCiooggoqqKAIKqigCCqooAgq6EcLWdLfs1Ahq18AAAAASUVORK5CYII=";

/** Finds out by trying, because servers describe their models differently or not at all. */
export async function checkLocalModel(baseURL: string, apiKey: string, model: string): Promise<LocalAbilities> {
  const client = createClient(baseURL, apiKey);
  // The first request loads the model, so its errors matter and are not caught.
  const reply = await client.chat.completions.create({
    model,
    messages: [{ role: "user", content: "Use the paint tool to paint the wall green." }],
    tools: [
      {
        type: "function",
        function: {
          name: "paint",
          description: "Paint the wall",
          parameters: { type: "object", properties: { colour: { type: "string" } }, required: ["colour"] },
        },
      },
    ],
  }).catch((error: unknown) => {
    // Ollama refuses the request outright for models without tool support.
    if (error instanceof OpenAI.BadRequestError && /tool/i.test(error.message)) return null;
    throw error;
  });
  const call = reply?.choices[0]?.message.tool_calls?.[0];
  const tools = call?.type === "function" && /green/i.test(call.function.arguments);
  const [images, context] = await Promise.all([tools && seesPictures(client, model), contextSize(baseURL, model)]);
  return { tools, images, context };
}

async function seesPictures(client: OpenAI, model: string): Promise<boolean> {
  try {
    const reply = await client.chat.completions.create({
      model,
      messages: [
        {
          role: "user",
          content: [
            { type: "image_url", image_url: { url: `data:image/png;base64,${TEST_PICTURE}` } },
            { type: "text", text: "Which colour is the left half of this picture, and which is the right half? Answer in a few words, left first." },
          ],
        },
      ],
    });
    const answer = withoutThinking(reply.choices[0]?.message.content ?? "");
    return /yellow[^]*blue/i.test(answer);
  } catch (error) {
    if (error instanceof OpenAI.APIConnectionError) throw error;
    return false; // the server refuses pictures for this model
  }
}

/** Ollama and llama.cpp report the size in use. Ollama's can be too small, and it then drops text silently. */
async function contextSize(baseURL: string, model: string): Promise<number | undefined> {
  const get = async (path: string) => {
    try {
      return (await (await fetch(new URL(path, baseURL), { signal: AbortSignal.timeout(3_000) })).json()) as any;
    } catch {
      return undefined;
    }
  };
  const [ollama, llama] = await Promise.all([get("/api/ps"), get("/props")]);
  const size =
    ollama?.models?.find?.((m: any) => m.name === model || m.model === model)?.context_length ??
    llama?.default_generation_settings?.n_ctx;
  return typeof size === "number" ? size : undefined;
}

function withoutThinking(text: string): string {
  return text.replace(/^\s*<think>[^]*?(<\/think>|$)/, "").trimStart();
}

export class LocalChat implements ChatModel {
  readonly #client: OpenAI;
  readonly #options: ChatOptions;
  readonly #messages: Message[];

  constructor(options: ChatOptions) {
    this.#options = options;
    this.#client = createClient(options.baseURL, options.apiKey);
    this.#messages = options.history ? [...(options.history as Message[])] : [{ role: "system", content: options.system }];
  }

  get history(): unknown[] {
    return this.#messages;
  }

  addUserMessage(text: string): void {
    this.#addUserParts([{ type: "text", text }]);
  }

  addToolResults(results: ToolResult[]): void {
    for (const { id, text } of results) {
      this.#messages.push({ role: "tool", tool_call_id: id, content: text || "(no output)" });
    }
    const pictures = results.flatMap((result) => result.pictures ?? []);
    if (!pictures.length) return;
    // Local models have little room, so only the newest pictures are kept.
    for (const message of this.#messages) {
      if (message.role !== "user" || typeof message.content === "string") continue;
      message.content = message.content.map((part) =>
        part.type === "image_url" ? { type: "text", text: "(older picture removed)" } : part,
      );
    }
    // Tool results can only hold text here, so pictures follow as a message.
    this.#addUserParts([
      { type: "text", text: "Pictures from the tool, in the order requested:" },
      ...pictures.map(({ mediaType, data }): Part => ({
        type: "image_url",
        image_url: { url: `data:${mediaType};base64,${data}` },
      })),
    ]);
  }

  /** Some models reject two user messages in a row, so they are joined. */
  #addUserParts(parts: Part[]): void {
    const last = this.#messages.at(-1);
    if (last?.role === "user") last.content = [...(last.content as Part[]), ...parts];
    else this.#messages.push({ role: "user", content: parts });
  }

  async respond(watch: Watcher, signal: AbortSignal): Promise<Turn> {
    const { model, tools } = this.#options;
    const stream = await this.#client.chat.completions.create(
      {
        model,
        messages: this.#messages,
        tools: tools.map(({ name, description, schema }) => ({
          type: "function" as const,
          function: { name, description, parameters: schema },
        })),
        stream: true,
      },
      { signal },
    );
    let text = "";
    let shown = "";
    let finish: string | null = null;
    const calls: { index: number; id: string; name: string; json: string }[] = [];
    for await (const chunk of stream) {
      const choice = chunk.choices[0];
      if (!choice) continue;
      finish = choice.finish_reason ?? finish;
      if (choice.delta?.content) {
        text += choice.delta.content;
        // Hold back what could still turn out to be a "<think>" tag.
        const visible = "<think>".startsWith(text.trimStart().slice(0, 7)) && !text.includes("</think>") ? "" : withoutThinking(text);
        if (visible.length > shown.length) {
          watch.text(visible.slice(shown.length));
          shown = visible;
        }
      }
      for (const part of choice.delta?.tool_calls ?? []) {
        // Some servers give every call index 0, so a new id also means a new call.
        let call = calls.findLast((c) => c.index === part.index);
        if (!call || (part.id && call.id && part.id !== call.id)) {
          call = { index: part.index, id: part.id ?? "", name: "", json: "" };
          calls.push(call);
        }
        call.name += part.function?.name ?? "";
        call.json += part.function?.arguments ?? "";
      }
    }
    signal.throwIfAborted();
    if (!text && !calls.length) {
      if (finish === "length") return { toolCalls: [], stop: "length" };
      throw new Error("The model sent an empty reply. Try again, or try another model.");
    }

    const visible = withoutThinking(text);
    const toolCalls = calls.map(({ id, name, json }) => ({
      id: id || `call_${crypto.randomUUID()}`,
      name,
      input: parseJson(json || "{}"),
    }));
    this.#messages.push({
      role: "assistant",
      content: visible,
      ...(toolCalls.length && {
        tool_calls: toolCalls.map(({ id, name, input }) => ({
          id,
          type: "function" as const,
          function: { name, arguments: JSON.stringify(input ?? {}) },
        })),
      }),
    });
    if (finish === "length") return { toolCalls, stop: "length" };
    return { toolCalls, stop: toolCalls.length ? "tools" : "done" };
  }
}
