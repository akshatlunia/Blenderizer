// Opens a real Blender with the packed bridge, in a temporary profile, so the
// user's own settings and any Blender they have open are not touched.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BlenderClient } from "../../src/blender/client.ts";
import { findBlender, installBridge, installedBridgeVersion } from "../../src/blender/install.ts";
import { type Session, listSessions, waitForSession } from "../../src/blender/sessions.ts";

const zip = join(import.meta.dirname, "..", "..", "build", "blenderizer_bridge.zip");

export interface TestBlender {
  /** A temporary folder, deleted by `close`. */
  home: string;
  process: ChildProcess;
  session: Session;
  client: BlenderClient;
  close(): Promise<void>;
}

export async function openTestBlender(): Promise<TestBlender> {
  const home = await mkdtemp(join(tmpdir(), "blenderizer-test-"));
  const profile = join(home, "profile");
  await mkdir(profile);
  process.env.BLENDERIZER_HOME = home;
  // Its own TEMP, because Blender keeps the file for "Recover Last Session" there.
  const env = { ...process.env, BLENDER_USER_RESOURCES: profile, TEMP: home, TMP: home };

  const found = await findBlender();
  assert.ok(found, "These tests need Blender 4.5 or later. Set BLENDERIZER_BLENDER to its blender.exe.");
  await installBridge(found, zip, env);
  assert.ok(await installedBridgeVersion(found, env));
  assert.deepEqual(await listSessions(), [], "installing must not start a session");

  const blender = spawn(found.path, ["--no-window-focus", "--window-geometry", "100", "100", "1280", "800"], {
    env,
    stdio: "ignore",
    windowsHide: true,
  });
  const session = await waitForSession((s) => s.pid === blender.pid);
  const client = await BlenderClient.connect(session);
  return {
    home,
    process: blender,
    session,
    client,
    async close() {
      client.close();
      if (blender.exitCode === null) {
        blender.kill();
        await once(blender, "exit");
      }
      await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
    },
  };
}
