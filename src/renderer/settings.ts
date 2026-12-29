// The dialog for choosing a model.
import type { ProviderId, ProviderInput, Settings } from "../shared.ts";
import { byId, make } from "./dom.ts";

const NOTES: Record<ProviderId, string> = {
  claude:
    "Needs an API key from platform.claude.com. Use is billed there, separately from a Claude subscription. Claude Opus 5.6 also requires that Anthropic may keep requests for 30 days.",
  openai: "Needs an API key from platform.openai.com. Use is billed there, separately from a ChatGPT subscription.",
  local:
    "Works with Ollama, LM Studio and llama.cpp. Start the server first. The model must support tools, and should support pictures. Set its context length to at least 32,000.",
};

const WEB_NOTES: Record<ProviderId, string> = {
  claude: "Claude searches by itself. Anthropic charges about 1 cent for each search.",
  openai: "ChatGPT searches by itself. OpenAI charges a little for each search.",
  local:
    "Searching needs a key from tavily.com, which has a free allowance. Searches go to Tavily. Without a key, the model can still read pages whose address you give it.",
};

const dialog = byId<HTMLDialogElement>("settings");
const form = byId<HTMLFormElement>("settings-form");
const url = byId<HTMLInputElement>("url");
const key = byId<HTMLInputElement>("key");
const models = byId<HTMLSelectElement>("models");
const find = byId<HTMLButtonElement>("find");
const save = byId<HTMLButtonElement>("save");
const web = byId<HTMLInputElement>("web");
const searchKey = byId<HTMLInputElement>("search-key");
const message = byId("settings-message");

let settings: Settings;
let onSaved: (warning: string | undefined) => void;
let request = 0; // answers to older requests are ignored

const provider = () => new FormData(form).get("provider") as ProviderId;
const input = (): ProviderInput => ({ provider: provider(), key: key.value, url: url.value });

function say(text: string, error = false): void {
  message.textContent = text;
  message.className = error ? "error" : "";
}

function setModels(names: string[], selected: string | undefined): void {
  models.replaceChildren(...names.map((name) => make("option", "", name)));
  if (selected) models.value = selected;
  models.disabled = save.disabled = names.length === 0;
}

function forgetModels(): void {
  request++;
  setModels([], undefined);
  find.disabled = false;
  say("");
}

function showProvider(): void {
  const id = provider();
  const saved = settings.providers[id];
  forgetModels();
  byId("provider-note").textContent = NOTES[id];
  byId("url-row").hidden = id !== "local";
  byId("key-label").textContent = id === "local" ? "API key, if the server needs one" : "API key";
  url.value = saved.url;
  key.value = "";
  key.placeholder = saved.hasKey ? "Saved. Leave empty to keep it" : "";
  web.checked = saved.web;
  searchKey.value = "";
  searchKey.placeholder = saved.hasSearchKey ? "Saved. Leave empty to keep it" : "";
  byId("web-note").textContent = WEB_NOTES[id];
  showSearchKey();
  if (saved.hasKey || (id === "local" && saved.model)) void findModels();
}

function showSearchKey(): void {
  byId("search-row").hidden = provider() !== "local" || !web.checked;
}

async function findModels(): Promise<void> {
  const current = ++request;
  const id = provider();
  find.disabled = true;
  say("Looking for models…");
  const result = await window.blenderizer.listModels(input());
  if (current !== request) return;
  find.disabled = false;
  if (!result.ok) return say(result.message, true);
  const saved = settings.providers[id].model;
  setModels(result.value.models, result.value.models.includes(saved) ? saved : result.value.suggested);
  say("");
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (save.disabled) return void findModels(); // Enter, before a model is chosen
  save.disabled = find.disabled = true;
  say(provider() === "local" ? "Testing the model. The first time can take a few minutes…" : "Saving…");
  const current = ++request;
  const result = await window.blenderizer.saveProvider({ ...input(), model: models.value, web: web.checked, searchKey: searchKey.value });
  if (current === request) save.disabled = find.disabled = false;
  if (!result.ok) return say(result.message, true);
  key.value = searchKey.value = "";
  dialog.close();
  onSaved(result.value);
});

byId("providers").addEventListener("change", showProvider);
for (const field of [url, key]) field.addEventListener("input", forgetModels);
web.addEventListener("change", showSearchKey);
find.addEventListener("click", () => void findModels());
byId("cancel").addEventListener("click", () => dialog.close());
dialog.addEventListener("close", () => (key.value = searchKey.value = ""));

export async function openSettings(saved: (warning: string | undefined) => void): Promise<void> {
  settings = await window.blenderizer.getSettings();
  onSaved = saved;
  const id = settings.provider ?? "claude";
  form.querySelector<HTMLInputElement>(`input[value="${id}"]`)!.checked = true;
  showProvider();
  dialog.showModal();
}
