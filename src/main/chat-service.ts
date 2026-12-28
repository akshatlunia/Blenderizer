// The chat behind the window: the current model, conversation and pictures.
import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { Agent } from "../agent/agent.ts";
import { systemPrompt } from "../agent/prompt.ts";
import { toolSpec, tools } from "../agent/tools.ts";
import type { BlenderClient } from "../blender/client.ts";
import { createChat, explainError, listModels } from "../llm/index.ts";
import { checkLocalModel, normalizeUrl } from "../llm/local.ts";
import type { ChatEvent, ModelChoices, ProviderInput, Result } from "../shared.ts";
import type { SettingsStore } from "./settings.ts";

/** Instructions, tools, one script and one picture need about this much. */
const MIN_CONTEXT = 16_000;

export interface ChatServiceOptions {
  settings: SettingsStore;
  blender: { readonly client: BlenderClient | null; readonly blenderVersion: string | null };
  /** For the pictures the model looks at. Emptied when a chat ends. */
  picturesFolder: string;
  emit(event: ChatEvent): void;
  /** Keeps the computer from sleeping until the returned function is called. */
  stayAwake(): () => void;
}

export class ChatService {
  readonly #options: ChatServiceOptions;
  #agent: Agent | null = null;
  #running: { abort: AbortController; done: Promise<void> } | null = null;
  #approvals = new Map<string, (allow: boolean) => void>();
  #pictures = 0;
  #questions = 0;

  constructor(options: ChatServiceOptions) {
    this.#options = options;
  }

  /** Starts working and returns at once. Progress arrives as events. */
  async send(text: string): Promise<Result> {
    if (this.#running) return { ok: false, message: "Still working on the last request." };
    const { settings, blender, emit } = this.#options;
    const { provider } = settings.view();
    if (!provider) return { ok: false, message: "Choose an AI model first." };
    if (!blender.client) return { ok: false, message: "Blender is not connected." };

    const abort = new AbortController();
    const letSleep = this.#options.stayAwake();
    const work = async () => {
      try {
        this.#agent ??= await this.#createAgent();
        await this.#agent.run(text, abort.signal);
      } catch (error) {
        if (abort.signal.aborted) emit({ type: "notice", text: "Stopped. Blender may still finish the step it was on." });
        else emit({ type: "error", text: explainError(provider, error) });
      } finally {
        letSleep();
        this.#running = null;
        emit({ type: "idle" });
      }
    };
    this.#running = { abort, done: work() };
    return { ok: true, value: undefined };
  }

  async stop(): Promise<void> {
    this.#running?.abort.abort();
    await this.#running?.done;
  }

  async newChat(): Promise<void> {
    await this.stop();
    this.#agent = null;
    await rm(this.#options.picturesFolder, { recursive: true, force: true, maxRetries: 3 });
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

  async saveProvider(input: ProviderInput & { model: string }): Promise<Result<string | undefined>> {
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
      await this.#options.settings.use(provider, { model, url, images, key });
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

  async #createAgent(): Promise<Agent> {
    const { settings, blender, picturesFolder, emit } = this.#options;
    const view = settings.view();
    const provider = view.provider!;
    const { model, url, images } = view.providers[provider];
    await mkdir(picturesFolder, { recursive: true });
    const usable = tools.filter((tool) => images || !tool.forSight);
    return new Agent({
      model: createChat(provider, {
        apiKey: settings.key(provider),
        model,
        system: systemPrompt({ blenderVersion: blender.blenderVersion ?? "5", canSee: images, recipes: provider === "local" }),
        tools: usable.map(toolSpec),
        ...(provider === "local" && { baseURL: url }),
      }),
      tools: usable,
      blender: () => blender.client,
      picturePath: (extension) => join(picturesFolder, `${++this.#pictures}.${extension}`),
      approve: (reasons, code, signal) => this.#ask(reasons, code, signal),
      emit,
    });
  }

  #ask(reasons: string[], code: string, signal: AbortSignal): Promise<boolean> {
    const id = String(++this.#questions);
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
