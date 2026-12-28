// Keeps the app connected to Blender.
import { BlenderClient, type Scene } from "../blender/client.ts";
import {
  type Blender,
  findBlender,
  installBridge,
  installedBridgeVersion,
  isBlenderRunning,
  startBlender,
} from "../blender/install.ts";
import { type Session, listSessions, waitForSession } from "../blender/sessions.ts";
import type { Result, Status } from "../shared.ts";

export class BlenderService {
  readonly #app: Status["app"];
  readonly #bridgeZip: string;
  #blender: Blender | null = null;
  #client: BlenderClient | null = null;
  #session: Session | null = null;
  #scene: Scene | null = null;
  #attaching: Promise<void> | null = null;

  constructor(app: Status["app"], bridgeZip: string) {
    this.#app = app;
    this.#bridgeZip = bridgeZip;
  }

  async status(): Promise<Status> {
    this.#blender ??= await findBlender();
    await this.#attach();
    const installed = this.#blender && (await installedBridgeVersion(this.#blender));
    return {
      app: this.#app,
      blender: this.#blender && { version: this.#blender.version },
      bridge: !installed ? "missing" : installed === this.#app.version ? "installed" : "outdated",
      connection: this.#session &&
        this.#scene && {
          blenderVersion: this.#session.blenderVersion,
          file: this.#scene.file,
          objectCount: this.#scene.objectCount,
        },
    };
  }

  get client(): BlenderClient | null {
    return this.#client;
  }

  get blenderVersion(): string | null {
    return this.#session?.blenderVersion ?? null;
  }

  /** Installs the bridge if needed, then opens Blender. */
  async connect(): Promise<Result> {
    try {
      const { blender, bridge, connection } = await this.status();
      if (connection) return { ok: true, value: undefined };
      if (!blender || !this.#blender) return { ok: false, message: "Blender 4.5 or later was not found on this computer." };
      const wasRunning = await isBlenderRunning();
      if (bridge !== "installed") await installBridge(this.#blender, this.#bridgeZip);
      if (wasRunning) {
        return { ok: false, message: "Blender is already open. Save your work, close Blender, then try again." };
      }
      startBlender(this.#blender);
      await waitForSession(() => true);
      await this.#attach();
      return this.#client ? { ok: true, value: undefined } : { ok: false, message: "Blender opened, but the app could not connect to it." };
    } catch (error) {
      return { ok: false, message: (error as Error).message };
    }
  }

  dispose(): void {
    this.#client?.close();
  }

  /** Connects to a running Blender if there is one, and refreshes the scene. */
  #attach(): Promise<void> {
    this.#attaching ??= this.#attachOnce().finally(() => (this.#attaching = null));
    return this.#attaching;
  }

  async #attachOnce(): Promise<void> {
    if (!this.#client) {
      for (const session of await listSessions()) {
        try {
          const client = await BlenderClient.connect(session);
          this.#client = client;
          this.#session = session;
          client.once("close", () => {
            this.#client = this.#session = this.#scene = null;
          });
          break;
        } catch {
          // Closing, or from an incompatible version. Try the next one.
        }
      }
    }
    const client = this.#client;
    if (!client) return;
    try {
      // While Blender is busy, keep showing the last known scene.
      if (this.#scene && (await client.ping()).busyWith) return;
      const scene = (await client.request("get_scene", { limit: 0 }, 10_000)) as Scene;
      if (this.#client === client) this.#scene = scene;
    } catch {
      // Busy or just closed. The next check sorts it out.
    }
  }
}
