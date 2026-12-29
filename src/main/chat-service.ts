// The chat behind the window: the current model, conversation and saved copies.
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { Agent } from "../agent/agent.ts";
import { systemPrompt } from "../agent/prompt.ts";
import { toolSpec, usableTools } from "../agent/tools.ts";
import type { BlenderClient } from "../blender/client.ts";
import { type Exported, exportGlb, restoreCopy, saveCopy } from "../blender/files.ts";
import { createChat, explainError, listModels } from "../llm/index.ts";
import { checkLocalModel, normalizeUrl } from "../llm/local.ts";
import type { ChatEvent, ChatSummary, ModelChoices, ProviderChoice, ProviderInput, Result } from "../shared.ts";
import { type Page, WebAccess } from "../web/access.ts";
import { searchTavily } from "../web/search.ts";
import { type ChatRecord, type ChatStore, recap } from "./chat-store.ts";
import type { SettingsStore } from "./settings.ts";

/** Instructions, tools, one script and one picture need about this much. */
const MIN_CONTEXT = 16_000;

/** Saved with the chat, so that it looks the same when it is opened again. */
const SAVED = new Set<ChatEvent["type"]>(["user", "text", "step", "step-done", "notice", "error", "copy", "copies-deleted", "restored", "exported"]);

const REOPENED = "The user has reopened this chat. Blender may have a different scene open now, so call get_scene first.";

const done: Result = { ok: true, value: undefined };
const failed = (message: string) => ({ ok: false as const, message });

export interface ChatServiceOptions {
  settings: SettingsStore;
  store: ChatStore;
  blender: { readonly client: BlenderClient | null; readonly blenderVersion: string | null };
  /** Shows a Save window. Resolves to null if the user cancels. */
  askWhereToSave(name: string): Promise<string | null>;
  readPage(url: string, signal: AbortSignal): Promise<Page>;
  emit(event: ChatEvent): void;
  /** Keeps the computer from sleeping until the returned function is called. */
  stayAwake(): () => void;
}

export class ChatService {
  readonly #options: ChatServiceOptions;
  #chat: ChatRecord | null = null;
  /** Whether anything was asked since the chat was opened. */
  #used = false;
  #agent: { agent: Agent; web: WebAccess | null; checkpoint(): void } | null = null;
  #running: { abort: AbortController; done: Promise<unknown> } | null = null;
  #approvals = new Map<string, (allow: boolean) => void>();
  #exports = new Set<string>();

  constructor(options: ChatServiceOptions) {
    this.#options = options;
  }

  /** Starts working and returns at once. Progress arrives as events. */
  async send(text: string): Promise<Result> {
    if (this.#running) return failed("Still working on the last request.");
    const { settings, blender, store } = this.#options;
    const { provider } = settings.view();
    if (!provider) return failed("Choose an AI model first.");
    const { client } = blender;
    if (!client) return failed("Blender is not connected.");

    const chat = (this.#chat ??= store.create(text));
    this.#used = true;
    const earlier = [...chat.events];
    this.#emit({ type: "user", text });

    const letSleep = this.#options.stayAwake();
    void this.#exclusively(async (signal) => {
      try {
        const copy = await this.#saveCopy(client, chat, `before “${text.length > 60 ? `${text.slice(0, 59)}…` : text}”`).catch((error: Error) => {
          this.#emit({ type: "notice", text: `The scene could not be saved first, so this request cannot be reversed in one click. ${error.message}` });
        });
        if (copy) this.#emit({ type: "copy", id: copy });
        await this.#pruneCopies(chat);
        signal.throwIfAborted();

        const { agent, web, retell } = await this.#prepareAgent(chat, earlier);
        web?.allowFrom(text);
        const notes = [chat.note, retell].filter(Boolean).map((note) => `[Note from the app: ${note}]\n\n`);
        chat.note = "";
        await agent.run(notes.join("") + text, signal);
      } catch (error) {
        if (signal.aborted) this.#emit({ type: "notice", text: "Stopped. Blender may still finish the step it was on." });
        else this.#emit({ type: "error", text: explainError(provider, error) });
      } finally {
        letSleep();
        this.#agent?.checkpoint();
        await this.#save();
      }
    }).finally(() => this.#options.emit({ type: "idle" }));
    return done;
  }

  async stop(): Promise<void> {
    this.#running?.abort.abort();
    await this.#running?.done;
  }

  /** Closes the current chat, and deals with its files as the user prefers. */
  async newChat(): Promise<void> {
    await this.stop();
    const { settings, store, emit } = this.#options;
    const chat = this.#chat;
    const used = this.#used;
    this.#chat = this.#agent = null;
    this.#used = false;
    if (!chat || !used) return;
    const { cleanUp } = settings.view();
    const bytes = await store.filesSize(chat.id);
    if (!bytes || cleanUp === "keep") return;
    if (cleanUp === "delete") return store.deleteFiles(chat.id);
    emit({ type: "clean-up", chat: { id: chat.id, title: chat.title, updatedAt: chat.updatedAt, bytes } });
  }

  listChats(): Promise<ChatSummary[]> {
    return this.#options.store.list();
  }

  async openChat(id: string): Promise<Result<ChatEvent[]>> {
    const { store } = this.#options;
    await this.newChat();
    try {
      const chat = await store.read(id);
      const events = await store.eventsToShow(chat);
      chat.note ||= REOPENED;
      this.#chat = chat;
      for (const event of events) if (event.type === "exported") this.#exports.add(event.path);
      return { ok: true, value: events };
    } catch {
      return failed("This chat could not be opened.");
    }
  }

  async deleteChat(id: string): Promise<void> {
    if (id === this.#chat?.id) {
      await this.stop();
      this.#chat = this.#agent = null;
      this.#used = false;
    }
    await this.#options.store.delete(id);
  }

  async finishChat(id: string, deleteFiles: boolean): Promise<void> {
    if (deleteFiles && id !== this.#chat?.id) await this.#options.store.deleteFiles(id);
  }

  /** Puts the scene back to a saved copy, after saving how it is now. */
  async restore(id: string): Promise<Result> {
    if (this.#running) return failed("Wait until the current request is finished.");
    const { client } = this.#options.blender;
    const chat = this.#chat;
    const copy = chat?.copies[id];
    if (!client) return failed("Blender is not connected.");
    if (!chat || !copy) return failed("That saved copy is gone.");
    return this.#exclusively(async () => {
      try {
        const now = await this.#saveCopy(client, chat, "before you went back");
        await restoreCopy(client, this.#options.store.copyPath(chat.id, id), copy);
        const saveAs = copy.file && !copy.named ? ` Blender treats it as a new file, so use File > Save As to save it as ${basename(copy.file)}.` : "";
        this.#emit({ type: "restored", text: `Blender is back to how it was ${copy.label}.${saveAs}`, copy: now });
        chat.note = `The user has put the Blender scene back to how it was ${copy.label}. Call get_scene to see what is there now.`;
        this.#used = true;
        await this.#pruneCopies(chat);
        await this.#save();
        return done;
      } catch (error) {
        return failed(`The scene could not be put back. ${(error as Error).message}`);
      }
    });
  }

  async exportModel(): Promise<Result> {
    if (this.#running) return failed("Wait until the current request is finished.");
    const { client } = this.#options.blender;
    if (!client) return failed("Blender is not connected.");
    return this.#exclusively(async () => {
      try {
        const { file } = await client.getScene({ limit: 0 });
        await this.#export(client, file ? basename(file, ".blend") : "model");
        await this.#save();
        return done;
      } catch (error) {
        return failed(`The model could not be exported. ${(error as Error).message}`);
      }
    });
  }

  /** Whether this file came from the app, so that its folder may be shown. */
  isExport(path: string): boolean {
    return this.#exports.has(path);
  }

  async #export(client: BlenderClient, name: string, objects?: string[]): Promise<(Exported & { path: string }) | null> {
    const path = await this.#options.askWhereToSave(name.replace(/[<>:"/\\|?*\x00-\x1f]/g, "").trim().slice(0, 80) || "model");
    if (!path) return null;
    const saved = await exportGlb(client, path, objects);
    this.#exports.add(path);
    const size = saved.bytes < 1e6 ? `${Math.ceil(saved.bytes / 1e3)} kB` : `${(saved.bytes / 1e6).toFixed(1)} MB`;
    this.#emit({ type: "exported", text: `Saved ${basename(path)} (${saved.faces.toLocaleString("en-US")} faces, ${size}).`, path });
    return { ...saved, path };
  }

  async #exclusively<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const abort = new AbortController();
    const result = work(abort.signal);
    this.#running = { abort, done: result.catch(() => {}) };
    try {
      return await result;
    } finally {
      this.#running = null;
    }
  }

  /** Shows an event and remembers it with the chat. */
  #emit(event: ChatEvent): void {
    this.#options.emit(event);
    const chat = this.#chat;
    if (!chat || !SAVED.has(event.type)) return;
    const last = chat.events.at(-1);
    if (event.type === "text" && last?.type === "text") last.text += event.text;
    else if (event.type === "text") chat.events.push({ ...event });
    else if (event.type === "step-done") {
      chat.events.push({ ...event, pictures: event.pictures.map((picture) => ({ ...picture, data: "" })) });
      void this.#save();
    } else chat.events.push(event);
  }

  async #save(): Promise<void> {
    const chat = this.#chat;
    if (!chat) return;
    chat.updatedAt = Date.now();
    if (this.#agent?.web) chat.addresses = this.#agent.web.known;
    try {
      await this.#options.store.save(chat);
    } catch (error) {
      this.#options.emit({ type: "error", text: `This chat could not be saved. ${(error as Error).message}` });
    }
  }

  async #saveCopy(client: BlenderClient, chat: ChatRecord, label: string): Promise<string> {
    const id = crypto.randomUUID();
    chat.copies[id] = { ...(await saveCopy(client, this.#options.store.copyPath(chat.id, id))), label };
    return id;
  }

  async #pruneCopies(chat: ChatRecord): Promise<void> {
    const ids = await this.#options.store.pruneCopies(chat);
    if (ids.length) this.#emit({ type: "copies-deleted", ids });
  }

  answerApproval(id: string, allow: boolean): void {
    this.#approvals.get(id)?.(allow);
  }

  async listModels(input: ProviderInput): Promise<Result<ModelChoices>> {
    try {
      const { key, url } = this.#resolve(input);
      if (input.provider !== "local" && !key) return { ok: false, message: "Enter your API key first." };
      const list = await listModels(input.provider, key, url);
      if (!list.models.length) {
        return { ok: false, message: input.provider === "local" ? "The server is running but has no models yet." : "This account has no models that Blenderizer can use." };
      }
      return { ok: true, value: list };
    } catch (error) {
      return { ok: false, message: explainError(input.provider, error) };
    }
  }

  async saveProvider(input: ProviderChoice): Promise<Result<string | undefined>> {
    const { provider, model } = input;
    try {
      const { key, url } = this.#resolve(input);
      let images = true;
      let warning: string | undefined;
      if (provider === "local") {
        const abilities = await checkLocalModel(url, key, model);
        if (!abilities.tools) {
          return { ok: false, message: `${model} did not manage to use a tool in a short test, so it cannot control Blender. Choose a model with tool support.` };
        }
        images = abilities.images;
        if (abilities.context && abilities.context < MIN_CONTEXT) {
          warning = `This model is set to remember only ${abilities.context.toLocaleString("en-US")} tokens, which is too little for most requests. Raise the context length to at least 32,000 in your model server.`;
        } else if (!images) warning = "This model cannot see pictures, so it will build without checking the result by eye.";
      }
      await this.newChat();
      const { settings } = this.#options;
      const searchKey = provider === "local" ? input.searchKey.trim() || settings.key("local", "searchKey") : "";
      await settings.use(provider, { model, url, images, key, web: input.web, searchKey });
      return { ok: true, value: warning };
    } catch (error) {
      return { ok: false, message: explainError(provider, error) };
    }
  }

  /** Fills in the saved key, but never sends it to a different server. */
  #resolve({ provider, key, url }: ProviderInput): { key: string; url: string } {
    const { settings } = this.#options;
    if (provider !== "local") return { key: key.trim() || settings.key(provider), url: "" };
    const address = normalizeUrl(url);
    const saved = settings.view().providers.local.url === address ? settings.key("local") : "";
    return { key: key.trim() || saved, url: address };
  }

  /** Continues the model's own record of the chat if there is one, or else retells the chat to it. */
  async #prepareAgent(chat: ChatRecord, earlier: ChatEvent[]) {
    if (this.#agent) return { ...this.#agent, retell: "" };
    const { settings, store, blender, readPage } = this.#options;
    const view = settings.view();
    const provider = view.provider!;
    const { model, url, images, web: allowWeb } = view.providers[provider];
    const local = provider === "local";
    const searchKey = settings.key("local", "searchKey");
    const web =
      local && allowWeb
        ? new WebAccess({ search: searchKey ? (query, signal) => searchTavily(searchKey, query, signal) : null, read: readPage, known: chat.addresses })
        : null;
    const tools = usableTools({ sight: images, web });
    const options = {
      apiKey: settings.key(provider),
      model,
      system: systemPrompt({
        blenderVersion: blender.blenderVersion ?? "5",
        canSee: images,
        web: allowWeb && (!local || !!searchKey),
        recipes: local,
      }),
      tools: tools.map(toolSpec),
      web: allowWeb && !local,
      ...(local && { baseURL: url }),
    };
    // A record only works with exactly the same model, instructions and account.
    const fingerprint = createHash("sha256").update(JSON.stringify([provider, options])).digest("hex");
    const saved = earlier.length ? await store.readHistory(chat.id) : null;
    const usable = saved?.fingerprint === fingerprint;
    const chatModel = createChat(provider, { ...options, ...(usable && { history: saved.messages }) });
    const checkpoint = () => void store.saveHistory(chat.id, { fingerprint, messages: chatModel.history }).catch(() => {});
    const agent = new Agent({
      model: chatModel,
      tools,
      web,
      blender: () => blender.client,
      picturePath: (extension) => store.newPicturePath(chat.id, extension),
      exportModel: (name, objects) => this.#export(blender.client!, name, objects),
      approve: (reasons, code, signal) => this.#ask(reasons, code, signal),
      emit: (event) => this.#emit(event),
      checkpoint,
    });
    this.#agent = { agent, web, checkpoint };
    const told = usable ? "" : recap(earlier);
    return { ...this.#agent, retell: told && `This is what was said and done earlier in this chat.\n${told}` };
  }

  #ask(reasons: string[], code: string, signal: AbortSignal): Promise<boolean> {
    const id = crypto.randomUUID();
    return new Promise((resolve) => {
      const answer = (allow: boolean) => {
        this.#approvals.delete(id);
        signal.removeEventListener("abort", decline);
        this.#options.emit({ type: "approval-done", id });
        resolve(allow && !signal.aborted);
      };
      const decline = () => answer(false);
      signal.addEventListener("abort", decline);
      this.#approvals.set(id, answer);
      this.#options.emit({ type: "approval", id, reasons, code });
    });
  }
}
