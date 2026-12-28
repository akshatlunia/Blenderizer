// Types shared by the main process and the window.
import type { AgentEvent } from "./agent/agent.ts";

export interface Status {
  app: { version: string; arch: string };
  blender: { version: string } | null;
  bridge: "missing" | "outdated" | "installed";
  connection: { blenderVersion: string; file: string | null; objectCount: number } | null;
}

export type Result<T = undefined> = { ok: true; value: T } | { ok: false; message: string };

export type ProviderId = "claude" | "openai" | "local";

/** Settings as the window sees them. Keys never leave the main process. */
export interface ProviderSettings {
  model: string;
  hasKey: boolean;
  /** Local only: the server's address. */
  url: string;
  /** Whether the model can see pictures. */
  images: boolean;
}

export interface Settings {
  /** The one in use, or null before setup. */
  provider: ProviderId | null;
  providers: Record<ProviderId, ProviderSettings>;
}

/** What the user typed. An empty key means "keep the saved one". */
export interface ProviderInput {
  provider: ProviderId;
  key: string;
  url: string;
}

export interface ModelChoices {
  models: string[];
  suggested: string | undefined;
}

export type ChatEvent =
  | AgentEvent
  | { type: "approval"; id: string; reasons: string[]; code: string }
  /** The question no longer needs an answer. */
  | { type: "approval-done"; id: string }
  | { type: "error"; text: string }
  /** The request has ended, for whatever reason. */
  | { type: "idle" };

export interface BlenderizerApi {
  getStatus(): Promise<Status>;
  connect(): Promise<Result>;
  getSettings(): Promise<Settings>;
  listModels(input: ProviderInput): Promise<Result<ModelChoices>>;
  /** Checks the model, saves the choice and starts a new chat. The value is an optional warning. */
  saveProvider(input: ProviderInput & { model: string }): Promise<Result<string | undefined>>;
  send(text: string): Promise<Result>;
  stop(): Promise<void>;
  newChat(): Promise<void>;
  answerApproval(id: string, allow: boolean): Promise<void>;
  onChatEvent(listener: (event: ChatEvent) => void): void;
}
