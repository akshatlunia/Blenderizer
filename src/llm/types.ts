// What the agent needs from a model, whoever provides it.

export interface ToolSpec {
  name: string;
  description: string;
  /** JSON Schema for the input. */
  schema: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  /** Not checked against the schema. Undefined if the model wrote invalid JSON. */
  input: unknown;
}

export interface Picture {
  mediaType: "image/jpeg" | "image/png";
  /** Base64. */
  data: string;
  /** Name of the file it is kept in. Not sent to the model. */
  file?: string;
}

export interface ToolResult {
  id: string;
  text: string;
  pictures?: Picture[];
  failed?: boolean;
}

export interface Turn {
  /** Every one of these needs a result before the next `respond`. */
  toolCalls: ToolCall[];
  /** Only run the tools when this is "tools". */
  stop: "done" | "tools" | "length" | "refused";
}

/** What happens while a reply arrives. */
export interface Watcher {
  text(text: string): void;
  /** The provider started something itself, such as a web search. */
  step(id: string, label: string): void;
  stepDone(id: string, failed: boolean, detail: string): void;
}

/** One conversation. History is only added to when a reply is complete. */
export interface ChatModel {
  addUserMessage(text: string): void;
  addToolResults(results: ToolResult[]): void;
  /** Asks for the next reply and passes it on as it arrives. */
  respond(watch: Watcher, signal: AbortSignal): Promise<Turn>;
  /** The conversation as JSON, for `ChatOptions.history`. Every tool call must have its result. */
  readonly history: unknown[];
}

export interface ChatOptions {
  apiKey: string;
  model: string;
  system: string;
  tools: ToolSpec[];
  /** Lets Claude and OpenAI search the web themselves. Local models get tools for it instead. */
  web?: boolean;
  /** Continues an earlier conversation. The other options must be the same as then. */
  history?: unknown[];
  /** Replaces the provider's address. Used for local servers and tests. */
  baseURL?: string;
}

export interface ModelList {
  models: string[];
  /** The one to select by default. */
  suggested: string | undefined;
}

/** What the chat shows when older messages are replaced by a summary for the model. The user still sees them all. */
export const COMPACTING = {
  label: "Summarising the earlier chat to make room",
  done: "The model now works from a summary of the older messages. You can still read all of them here.",
  failed: "No summary was made, so the model still has the older messages.",
};

/** A link to a source, in the form the chat turns into a clickable one. */
export function sourceLink(url: string): string {
  const name = URL.canParse(url) ? new URL(url).hostname.replace(/^www\./, "") : "source";
  return ` ([${name}](${url.replace(/\(/g, "%28").replace(/\)/g, "%29")}))`;
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
