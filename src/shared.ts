// Types shared by the main process and the window.

export interface Status {
  app: { version: string; arch: string };
  blender: { version: string } | null;
  bridge: "missing" | "outdated" | "installed";
  connection: { blenderVersion: string; file: string | null; objectCount: number } | null;
}

export type ConnectResult = { ok: true } | { ok: false; message: string };

export interface BlenderizerApi {
  getStatus(): Promise<Status>;
  connect(): Promise<ConnectResult>;
}
