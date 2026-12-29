// The list of saved chats, and the question about a finished chat's files.
import type { ChatSummary, CleanUp } from "../shared.ts";
import { byId, make } from "./dom.ts";

const api = window.blenderizer;
const dialog = byId<HTMLDialogElement>("chats");
const list = byId("chat-list");
const cleanUp = byId<HTMLSelectElement>("clean-up");
const question = byId<HTMLDialogElement>("finish");
const always = byId<HTMLInputElement>("finish-always");

const formatSize = (bytes: number) => (bytes < 1e6 ? `${Math.ceil(bytes / 1e3)} kB` : `${(bytes / 1e6).toFixed(1)} MB`);
const formatTime = new Intl.DateTimeFormat(undefined, { dateStyle: "medium", timeStyle: "short" });

function showChat(chat: ChatSummary, open: (id: string) => void, deleted: (id: string) => void): HTMLElement {
  const title = make("button", "open", make("strong", "", chat.title), make("span", "", `${formatTime.format(chat.updatedAt)}${chat.bytes ? ` · ${formatSize(chat.bytes)}` : ""}`));
  const remove = make("button", "quiet", "Delete");
  const row = make("li", "", title, remove);
  title.type = remove.type = "button";
  title.addEventListener("click", () => {
    dialog.close();
    open(chat.id);
  });
  remove.addEventListener("click", async () => {
    if (!remove.classList.contains("sure")) {
      remove.classList.add("sure");
      remove.textContent = "Delete for good?";
      return;
    }
    await api.deleteChat(chat.id);
    row.remove();
    byId("no-chats").hidden = !!list.childElementCount;
    deleted(chat.id);
  });
  remove.addEventListener("blur", () => {
    remove.classList.remove("sure");
    remove.textContent = "Delete";
  });
  return row;
}

export async function openChats(open: (id: string) => void, deleted: (id: string) => void): Promise<void> {
  const [chats, settings] = await Promise.all([api.listChats(), api.getSettings()]);
  list.replaceChildren(...chats.map((chat) => showChat(chat, open, deleted)));
  byId("no-chats").hidden = !!chats.length;
  cleanUp.value = settings.cleanUp;
  dialog.showModal();
}

cleanUp.addEventListener("change", () => void api.setCleanUp(cleanUp.value as CleanUp));
byId("close-chats").addEventListener("click", () => dialog.close());

/** Asks once. Closing the question keeps the files. */
export function askCleanUp(chat: ChatSummary): void {
  byId("finish-text").textContent = `“${chat.title}” has pictures and saved copies of your scene that take up ${formatSize(chat.bytes)}. Without them you can still read the chat, but you can no longer go back to an earlier version.`;
  always.checked = false;
  question.returnValue = "keep";
  question.showModal();
  question.addEventListener(
    "close",
    async () => {
      const choice = question.returnValue === "delete" ? "delete" : "keep";
      if (always.checked) await api.setCleanUp(choice);
      await api.finishChat(chat.id, choice === "delete");
    },
    { once: true },
  );
}
