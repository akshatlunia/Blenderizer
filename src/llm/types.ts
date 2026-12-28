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

/** One conversation. History is only added to when a reply is complete. */
export interface ChatModel {
  addUserMessage(text: string): void;
  addToolResults(results: ToolResult[]): void;
  /** Asks for the next reply and passes on its text as it arrives. */
  respond(onText: (text: string) => void, signal: AbortSignal): Promise<Turn>;
}

export interface ChatOptions {
  apiKey: string;
  model: string;
  system: string;
  tools: ToolSpec[];
  /** Replaces the provider's address. Used for local servers and tests. */
  baseURL?: string;
}

export interface ModelList {
  models: string[];
  /** The one to select by default. */
  suggested: string | undefined;
}

export function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
