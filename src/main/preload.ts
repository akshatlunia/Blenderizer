import { contextBridge, ipcRenderer } from "electron";
import type { BlenderizerApi } from "../shared.ts";

const api: BlenderizerApi = {
  getStatus: () => ipcRenderer.invoke("status"),
  connect: () => ipcRenderer.invoke("connect"),
};

contextBridge.exposeInMainWorld("blenderizer", api);
