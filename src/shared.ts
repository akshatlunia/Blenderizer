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
  /** Whether it may use the web. */
  web: boolean;
  /** Local only: whether there is a key for the search service. */
  hasSearchKey: boolean;
}

/** What to do with a chat's pictures and saved copies when it ends. */
export type CleanUp = "ask" | "keep" | "delete";

export interface Settings {
  /** The one in use, or null before setup. */
  provider: ProviderId | null;
  providers: Record<ProviderId, ProviderSettings>;
  cleanUp: CleanUp;
}

/** What the user typed. An empty key means "keep the saved one". */
export interface ProviderInput {
  provider: ProviderId;
  key: string;
  url: string;
}

/** The rest of the settings dialog. An empty search key also means "keep the saved one". */
export interface ProviderChoice extends ProviderInput {
  model: string;
  web: boolean;
  searchKey: string;
}

export interface ModelChoices {
  models: string[];
  suggested: string | undefined;
}

export interface ChatSummary {
  id: string;
  title: string;
  updatedAt: number;
  /** Size of its pictures and saved copies. */
  bytes: number;
}

export type ChatEvent =
  | AgentEvent
  | { type: "user"; text: string }
  /** The scene was saved before the latest request. */
  | { type: "copy"; id: string }
  | { type: "copies-deleted"; ids: string[] }
  /** The scene was put back. `copy` is how it was just before that, or null if that is gone. */
  | { type: "restored"; text: string; copy: string | null }
  | { type: "exported"; text: string; path: string }
  | { type: "approval"; id: string; reasons: string[]; code: string }
  /** The question no longer needs an answer. */
  | { type: "approval-done"; id: string }
  | { type: "error"; text: string }
  /** The request has ended, for whatever reason. */
  | { type: "idle" }
  /** A chat was closed, and the user has to decide about its files. */
  | { type: "clean-up"; chat: ChatSummary };

export interface BlenderizerApi {
  getStatus(): Promise<Status>;
  connect(): Promise<Result>;
  getSettings(): Promise<Settings>;
  listModels(input: ProviderInput): Promise<Result<ModelChoices>>;
  /** Checks the model, saves the choice and starts a new chat. The value is an optional warning. */
  saveProvider(input: ProviderChoice): Promise<Result<string | undefined>>;
  send(text: string): Promise<Result>;
  stop(): Promise<void>;
  newChat(): Promise<void>;
  listChats(): Promise<ChatSummary[]>;
  /** The value is everything to show. */
  openChat(id: string): Promise<Result<ChatEvent[]>>;
  deleteChat(id: string): Promise<void>;
  /** Answers "clean-up". */
  finishChat(id: string, deleteFiles: boolean): Promise<void>;
  setCleanUp(choice: CleanUp): Promise<void>;
  /** Puts the scene back to a saved copy. */
  restore(copy: string): Promise<Result>;
  exportModel(): Promise<Result>;
  showExport(path: string): Promise<void>;
  /** Opens a web page in a window of the app. */
  openLink(url: string): Promise<void>;
  answerApproval(id: string, allow: boolean): Promise<void>;
  onChatEvent(listener: (event: ChatEvent) => void): void;
}
