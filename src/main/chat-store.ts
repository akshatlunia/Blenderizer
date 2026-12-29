// Saved chats. Each has a folder:
//   chat.json      what was said and done
//   history.json   the model's own record, needed to continue exactly
//   pictures/      what the model looked at
//   copies/        the scene before each request
import { mkdir, readFile, readdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { SavedCopy } from "../blender/files.ts";
import type { ChatEvent, ChatSummary } from "../shared.ts";

/** Older copies are deleted, because each one is a whole Blender file. */
export const MAX_COPIES = 10;

const FILES = ["pictures", "copies", "history.json"];

export interface ChatRecord {
  version: 1;
  id: string;
  title: string;
  updatedAt: number;
  /** Pictures are kept as files, so their data is empty here. */
  events: ChatEvent[];
  copies: Record<string, SavedCopy & { label: string }>;
  /** Told to the model with the next request. */
  note: string;
  /** Web addresses that a local model may open. */
  addresses: string[];
}

export interface History {
  /** Identifies the model and instructions it belongs to. */
  fingerprint: string;
  messages: unknown[];
}

async function sizeOf(path: string): Promise<number> {
  const info = await stat(path).catch(() => null);
  if (!info?.isDirectory()) return info?.size ?? 0;
  const sizes = await Promise.all((await readdir(path)).map((name) => sizeOf(join(path, name))));
  return sizes.reduce((sum, size) => sum + size, 0);
}

export class ChatStore {
  readonly #folder: string;
  #writing: Promise<void> = Promise.resolve();

  constructor(folder: string) {
    this.#folder = folder;
  }

  create(title: string): ChatRecord {
    const short = title.replace(/\s+/g, " ").trim();
    return {
      version: 1,
      id: crypto.randomUUID(),
      title: short.length > 70 ? `${short.slice(0, 69)}…` : short,
      updatedAt: Date.now(),
      events: [],
      copies: {},
      note: "",
      addresses: [],
    };
  }

  #path(id: string, ...parts: string[]): string {
    if (!/^[\w-]+$/.test(id)) throw new Error("Not a chat.");
    return join(this.#folder, id, ...parts);
  }

  copyPath = (id: string, copy: string) => this.#path(id, "copies", `${copy}.blend`);

  newPicturePath = (id: string, extension: string) => this.#path(id, "pictures", `${crypto.randomUUID()}.${extension}`);

  /** One write at a time, and never a half-written file. */
  #write(id: string, name: string, data: object): Promise<void> {
    const text = JSON.stringify(data); // now, before it changes
    this.#writing = this.#writing
      .catch(() => {})
      .then(async () => {
        await mkdir(this.#path(id), { recursive: true });
        await writeFile(this.#path(id, `${name}.new`), text);
        await rename(this.#path(id, `${name}.new`), this.#path(id, name));
      });
    return this.#writing;
  }

  save(chat: ChatRecord): Promise<void> {
    return this.#write(chat.id, "chat.json", chat);
  }

  saveHistory(id: string, history: History): Promise<void> {
    return this.#write(id, "history.json", history);
  }

  async readHistory(id: string): Promise<History | null> {
    try {
      return JSON.parse(await readFile(this.#path(id, "history.json"), "utf8")) as History;
    } catch {
      return null;
    }
  }

  async read(id: string): Promise<ChatRecord> {
    await this.#writing.catch(() => {});
    return JSON.parse(await readFile(this.#path(id, "chat.json"), "utf8")) as ChatRecord;
  }

  /** What to show for a saved chat, without anything that no longer works. */
  async eventsToShow(chat: ChatRecord): Promise<ChatEvent[]> {
    const copies = new Set(await readdir(this.#path(chat.id, "copies")).catch(() => []));
    const finished = new Set(chat.events.map((event) => event.type === "step-done" && event.id));
    const shown: ChatEvent[] = [];
    for (const event of chat.events) {
      if (event.type === "copy" && !copies.has(`${event.id}.blend`)) continue;
      if (event.type === "restored" && !copies.has(`${event.copy}.blend`)) shown.push({ ...event, copy: null });
      else if (event.type === "step-done") {
        const pictures = await Promise.all(
          event.pictures.map(async (picture) => ({
            ...picture,
            data: await readFile(this.#path(chat.id, "pictures", picture.file ?? "none"), "base64").catch(() => ""),
          })),
        );
        shown.push({ ...event, pictures });
      } else shown.push(event);
      if (event.type === "step" && !finished.has(event.id)) {
        shown.push({ type: "step-done", id: event.id, failed: true, detail: "The app closed before this finished.", pictures: [] });
      }
    }
    return shown;
  }

  /** Newest first. */
  async list(): Promise<ChatSummary[]> {
    const ids = await readdir(this.#folder).catch(() => []);
    const chats = await Promise.all(
      ids.map(async (id) => {
        try {
          const { title, updatedAt } = await this.read(id);
          return { id, title, updatedAt, bytes: await this.filesSize(id) };
        } catch {
          return []; // not a chat, or damaged
        }
      }),
    );
    return chats.flat().sort((a, b) => b.updatedAt - a.updatedAt);
  }

  async filesSize(id: string): Promise<number> {
    const sizes = await Promise.all(FILES.map((name) => sizeOf(this.#path(id, name))));
    return sizes.reduce((sum, size) => sum + size, 0);
  }

  /** Deletes all but the newest copies and returns the ones deleted. */
  async pruneCopies(chat: ChatRecord): Promise<string[]> {
    const old = Object.keys(chat.copies).slice(0, -MAX_COPIES);
    for (const copy of old) {
      await rm(this.copyPath(chat.id, copy), { force: true });
      delete chat.copies[copy];
    }
    return old;
  }

  /** Deletes the pictures and copies. The conversation can still be read. */
  async deleteFiles(id: string): Promise<void> {
    await this.#writing.catch(() => {});
    for (const name of FILES) await rm(this.#path(id, name), { recursive: true, force: true, maxRetries: 3 });
  }

  async delete(id: string): Promise<void> {
    await this.#writing.catch(() => {});
    await rm(this.#path(id), { recursive: true, force: true, maxRetries: 3 });
  }
}

/** Retells a chat for a model that has no record of it. */
export function recap(events: ChatEvent[], limit = 12_000): string {
  const results = new Map(events.flatMap((event) => (event.type === "step-done" ? [[event.id, event.failed] as const] : [])));
  const lines = events.flatMap((event) => {
    if (event.type === "user") return `User: ${event.text}`;
    if (event.type === "text") return `You: ${event.text.trim()}`;
    if (event.type === "step") return `You did: ${event.label}${results.get(event.id) === false ? "" : " (did not work)"}`;
    if (event.type === "restored" || event.type === "exported") return `(${event.text})`;
    return [];
  });
  const text = lines.join("\n");
  return text.length > limit ? `(The beginning is left out.)\n${text.slice(-limit)}` : text;
}
