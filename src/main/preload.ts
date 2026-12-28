import { contextBridge, ipcRenderer } from "electron";
import type { BlenderizerApi, ChatEvent } from "../shared.ts";

const api: BlenderizerApi = {
  getStatus: () => ipcRenderer.invoke("status"),
  connect: () => ipcRenderer.invoke("connect"),
  getSettings: () => ipcRenderer.invoke("settings"),
  listModels: (input) => ipcRenderer.invoke("list-models", input),
  saveProvider: (input) => ipcRenderer.invoke("save-provider", input),
  send: (text) => ipcRenderer.invoke("send", text),
  stop: () => ipcRenderer.invoke("stop"),
  newChat: () => ipcRenderer.invoke("new-chat"),
  answerApproval: (id, allow) => ipcRenderer.invoke("answer-approval", id, allow),
  onChatEvent: (listener) => {
    ipcRenderer.on("chat-event", (_event, chatEvent: ChatEvent) => listener(chatEvent));
  },
};

contextBridge.exposeInMainWorld("blenderizer", api);
