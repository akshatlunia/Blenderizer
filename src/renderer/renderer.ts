import type { BlenderizerApi, Status } from "../shared.ts";

declare global {
  interface Window {
    blenderizer: BlenderizerApi;
  }
}

const REFRESH_MS = 2_000;
const element = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
const button = element<HTMLButtonElement>("connect");
const problem = element("problem");
let connecting = false;

const bridgeText = { missing: "Not installed", outdated: "Needs an update", installed: "Installed" };

function show(status: Status): void {
  const { app, blender, bridge, connection } = status;
  element("summary").textContent = connection
    ? "Connected to Blender. Chat arrives in the next version."
    : blender
      ? "Not connected to Blender."
      : "Blender 4.5 or later was not found on this computer.";
  element("blender").textContent = connection?.blenderVersion ?? blender?.version ?? "Not found";
  element("bridge").textContent = bridgeText[bridge];
  element("file").textContent = connection
    ? `${connection.file ?? "Unsaved scene"} (${connection.objectCount} objects)`
    : "None";
  element("app").textContent = `${app.version} (${app.arch})`;

  button.hidden = !blender || !!connection;
  button.disabled = connecting;
  button.textContent = connecting
    ? "Opening Blender…"
    : bridge === "installed"
      ? "Open Blender"
      : "Install bridge and open Blender";
  if (connection) problem.hidden = true;
}

async function refresh(): Promise<void> {
  show(await window.blenderizer.getStatus());
  document.body.dataset.ready = "true";
}

button.addEventListener("click", async () => {
  connecting = true;
  problem.hidden = true;
  button.disabled = true;
  button.textContent = "Opening Blender…";
  const result = await window.blenderizer.connect();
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
