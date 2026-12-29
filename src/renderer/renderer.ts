import type { BlenderizerApi, ProviderId, Result, Settings, Status } from "../shared.ts";
import { askCleanUp, openChats } from "./chats.ts";
import { byId } from "./dom.ts";
import { clearLog, enableRestores, setRestoreHandler, showEvent, showNotice, showWorking } from "./log.ts";
import { openSettings } from "./settings.ts";

declare global {
  interface Window {
    blenderizer: BlenderizerApi;
  }
}

const REFRESH_MS = 2_000;
const NAMES: Record<ProviderId, string> = { claude: "Claude", openai: "ChatGPT", local: "Local" };
const api = window.blenderizer;
const input = byId<HTMLTextAreaElement>("input");
const send = byId<HTMLButtonElement>("send");
const stop = byId<HTMLButtonElement>("stop");
const connect = byId<HTMLButtonElement>("connect");
const newChat = byId<HTMLButtonElement>("new-chat");
const chats = byId<HTMLButtonElement>("open-chats");
const exportButton = byId<HTMLButtonElement>("export");
const problem = byId("problem");

let status: Status | null = null;
let settings: Settings | null = null;
let connecting = false;
let busy = false;
let started = false; // the chat has messages
let chatId = ""; // set when a saved chat was opened

function update(): void {
  if (!status || !settings) return;
  const { blender, bridge, connection } = status;
  const model = settings.provider && settings.providers[settings.provider].model;

  byId("blender").classList.toggle("connected", !!connection);
  byId("blender-text").textContent = connection
    ? `Blender: ${connection.file?.split(/[\\/]/).at(-1) ?? "unsaved scene"}`
    : connecting
      ? "Opening Blender…"
      : blender
        ? "Blender is not connected"
        : "Blender was not found";
  byId("setup-blender-text").textContent = connection
    ? `Connected to Blender ${connection.blenderVersion}`
    : blender
      ? "Connect to Blender"
      : "Install Blender 4.5 or later, then come back here";
  connect.hidden = !blender || !!connection;
  connect.disabled = connecting;
  connect.textContent = connecting ? "Opening Blender…" : bridge === "installed" ? "Open Blender" : "Install bridge and open Blender";
  if (connection) problem.hidden = true;

  byId("setup-model-text").textContent = model ? `Using ${model}` : "Choose an AI model";
  byId("choose-model").hidden = !!model;
  byId("model").textContent = model ? `${NAMES[settings.provider!]}: ${model}` : "Choose AI model";

  const ready = !!connection && !!model;
  byId("welcome").hidden = started;
  byId("examples").hidden = !ready;
  send.hidden = busy;
  stop.hidden = !busy;
  send.disabled = !ready || !input.value.trim();
  newChat.disabled = !started;
  chats.disabled = busy;
  exportButton.disabled = busy || !connection;
  enableRestores(!busy && !!connection);
}

async function refresh(): Promise<void> {
  settings ??= await api.getSettings();
  status = await api.getStatus();
  update();
  document.body.dataset.ready = "true";
}

async function submit(text: string): Promise<void> {
  if (!text || busy) return;
  busy = started = true;
  showWorking(true);
  update();
  const result = await api.send(text);
  if (result.ok) return;
  busy = false;
  showWorking(false);
  showNotice(result.message, true);
  input.value ||= text;
  update();
}

/** Something that takes a moment and does not involve the model. */
async function work(task: () => Promise<Result<unknown>>): Promise<void> {
  if (busy) return;
  busy = true;
  update();
  const result = await task();
  busy = false;
  if (!result.ok) {
    started = true;
    showNotice(result.message, true);
  }
  update();
}

async function openChat(id: string): Promise<void> {
  const result = await api.openChat(id);
  clearLog();
  started = true;
  chatId = id;
  if (result.ok) for (const event of result.value) showEvent(event);
  else showNotice(result.message, true);
  update();
  input.focus();
}

async function startNewChat(): Promise<void> {
  await api.newChat();
  clearLog();
  started = false;
  chatId = "";
  update();
  input.focus();
}

api.onChatEvent((event) => {
  if (event.type === "clean-up") return askCleanUp(event.chat);
  if (event.type === "exported") started = true;
  if (event.type !== "idle") return showEvent(event);
  busy = false;
  stop.disabled = false;
  showWorking(false);
  update();
});

byId("composer").addEventListener("submit", (event) => {
  event.preventDefault();
  if (send.disabled || busy) return;
  const text = input.value.trim();
  input.value = "";
  void submit(text);
});
input.addEventListener("input", update);
input.addEventListener("keydown", (event) => {
  if (event.key !== "Enter" || event.shiftKey || event.isComposing) return;
  event.preventDefault();
  byId<HTMLFormElement>("composer").requestSubmit();
});
byId("examples").addEventListener("click", (event) => {
  if (event.target instanceof HTMLButtonElement) void submit(event.target.textContent!);
});
stop.addEventListener("click", () => {
  stop.disabled = true;
  void api.stop();
});
newChat.addEventListener("click", () => void startNewChat());
exportButton.addEventListener("click", () => void work(api.exportModel));
setRestoreHandler((copy) => void work(() => api.restore(copy)));
chats.addEventListener("click", () =>
  void openChats(openChat, (id) => {
    if (id === chatId) void startNewChat();
  }),
);

for (const id of ["model", "choose-model"]) {
  byId(id).addEventListener("click", () =>
    openSettings(async (warning) => {
      settings = await api.getSettings();
      await startNewChat();
      if (warning) {
        problem.textContent = warning;
        problem.hidden = false;
      }
    }),
  );
}

connect.addEventListener("click", async () => {
  connecting = true;
  problem.hidden = true;
  update();
  const result = await api.connect();
  connecting = false;
  if (!result.ok) {
    problem.textContent = result.message;
    problem.hidden = false;
  }
  await refresh();
});

async function poll(): Promise<void> {
  await refresh().catch(console.error);
  setTimeout(poll, REFRESH_MS);
}
void poll();
