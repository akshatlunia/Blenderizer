// Talks to the bridge inside Blender. The protocol is described in bridge/server.py.
import { EventEmitter } from "node:events";
import { type Socket, connect } from "node:net";
import type { Session } from "./sessions.ts";

export const PROTOCOL = 1;

export class BridgeError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = "BridgeError";
    this.code = code;
  }
}

export interface ScriptResult {
  ok: boolean;
  /** Everything the script printed. */
  output: string;
  /** The script's `result` variable, or its Python repr if it is not JSON. */
  result?: unknown;
  error?: string;
  /** Whether a failed script's changes were taken back. */
  rolledBack?: boolean;
}

export interface SceneObject {
  name: string;
  type: string;
  location: number[];
  rotationDegrees: number[];
  dimensions: number[];
  visible: boolean;
  selected: boolean;
  parent: string | null;
  materials: string[];
  modifiers: string[];
  vertices?: number;
  faces?: number;
}

export interface Scene {
  file: string | null;
  unsavedChanges: boolean;
  scene: string;
  mode: string;
  units: { system: string; scale: number };
  activeObject: string | null;
  objectCount: number;
  objects: SceneObject[];
}

export type AngleName = "front" | "right" | "back" | "left" | "top" | "bottom" | "perspective";

export interface ViewOptions {
  /** A named angle, or [azimuth, elevation] in degrees. */
  shots: { angle: AngleName | [number, number]; path: string }[];
  /** Frame only these objects. Everything visible is framed by default. */
  objects?: string[];
  shading?: "solid" | "material";
  overlays?: boolean;
  width?: number;
  height?: number;
}

interface Pending {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
}

/** Emits "close" once, when the connection ends for any reason. */
export class BlenderClient extends EventEmitter<{ close: [] }> {
  #socket: Socket;
  #pending = new Map<number, Pending>();
  #nextId = 1;
  #chunks: Buffer[] = [];
  #closed = false;

  private constructor(socket: Socket) {
    super();
    this.#socket = socket;
    socket.setNoDelay(true);
    socket.on("data", (chunk: Buffer) => this.#receive(chunk));
    socket.on("error", () => {}); // "close" always follows
    socket.on("close", () => this.#end());
  }

  static async connect(session: Pick<Session, "port" | "token">, timeoutMs = 5_000): Promise<BlenderClient> {
    const socket = connect({ host: "127.0.0.1", port: session.port });
    await new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => socket.destroy(new Error("Timed out connecting to Blender.")), timeoutMs);
      socket.once("connect", () => (clearTimeout(timer), socket.off("error", reject), resolve()));
      socket.once("error", (error) => (clearTimeout(timer), reject(error)));
    });
    const client = new BlenderClient(socket);
    try {
      await client.request("hello", { token: session.token, protocol: PROTOCOL }, timeoutMs);
    } catch (error) {
      client.close();
      throw error;
    }
    return client;
  }

  get closed(): boolean {
    return this.#closed;
  }

  close(): void {
    this.#socket.destroy();
    this.#end();
  }

  /**
   * A timeout only stops waiting: Blender cannot be interrupted from outside.
   * Closing the client cancels requests that Blender has not started.
   */
  request(method: string, params: object = {}, timeoutMs = 120_000): Promise<unknown> {
    if (this.#closed) return Promise.reject(new BridgeError("closed", "Not connected to Blender."));
    const id = this.#nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new BridgeError("timeout", `Blender did not finish "${method}" within ${timeoutMs / 1000} seconds.`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      this.#socket.write(`${JSON.stringify({ id, method, params })}\n`);
    });
  }

  /** Answered even while Blender is busy; `busyWith` names the running command. */
  ping(timeoutMs = 2_000) {
    return this.request("ping", {}, timeoutMs) as Promise<{ busyWith: string | null }>;
  }

  getScene(options: { limit?: number } = {}) {
    return this.request("get_scene", options) as Promise<Scene>;
  }

  /** Runs a script as one undo step, and takes its changes back if it fails. */
  runPython(code: string, options: { label?: string | undefined; readOnly?: boolean } = {}, timeoutMs?: number) {
    const params = { code, label: options.label, read_only: options.readOnly };
    return this.request("run_python", params, timeoutMs) as Promise<ScriptResult>;
  }

  undo(steps = 1) {
    return this.request("undo", { steps }) as Promise<{ undone: number }>;
  }

  viewModel(options: ViewOptions) {
    // The first material preview on a computer can take over a minute.
    return this.request("view_model", options, 300_000) as Promise<{ files: string[] }>;
  }

  screenshotEditor(path: string) {
    return this.request("screenshot_editor", { path }) as Promise<{ file: string }>;
  }

  #receive(chunk: Buffer): void {
    let start = 0;
    for (let end = chunk.indexOf(10); end !== -1; end = chunk.indexOf(10, start)) {
      this.#chunks.push(chunk.subarray(start, end));
      const line = Buffer.concat(this.#chunks).toString("utf8");
      this.#chunks = [];
      start = end + 1;
      this.#settle(line);
    }
    if (start < chunk.length) this.#chunks.push(chunk.subarray(start));
  }

  #settle(line: string): void {
    let message: { id?: number; result?: unknown; error?: { code: string; message: string } };
    try {
      message = JSON.parse(line);
    } catch {
      this.close();
      return;
    }
    const pending = this.#pending.get(message.id ?? -1);
    if (!pending) return; // the caller stopped waiting
    this.#pending.delete(message.id!);
    clearTimeout(pending.timer);
    if (message.error) pending.reject(new BridgeError(message.error.code, message.error.message));
    else pending.resolve(message.result);
  }

  #end(): void {
    if (this.#closed) return;
    this.#closed = true;
    for (const pending of this.#pending.values()) {
      clearTimeout(pending.timer);
      pending.reject(new BridgeError("closed", "The connection to Blender closed."));
    }
    this.#pending.clear();
    this.emit("close");
  }
}
