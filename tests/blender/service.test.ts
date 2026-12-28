// The path behind the app's button: install the bridge, open Blender, connect.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { isBlenderRunning } from "../../src/blender/install.ts";
import { listSessions } from "../../src/blender/sessions.ts";
import { BlenderService } from "../../src/main/blender-service.ts";

const root = join(import.meta.dirname, "..", "..");
const { version } = JSON.parse(await readFile(join(root, "package.json"), "utf8"));

test("installs the bridge, opens Blender and connects", async (t) => {
  assert.equal(await isBlenderRunning(), false, "Close Blender before running this test.");
  const home = await mkdtemp(join(tmpdir(), "blenderizer-test-"));
  await mkdir(join(home, "profile"));
  process.env.BLENDERIZER_HOME = home;
  process.env.BLENDER_USER_RESOURCES = join(home, "profile");
  const service = new BlenderService({ version, arch: process.arch }, join(root, "build", "blenderizer_bridge.zip"));
  t.after(async () => {
    service.dispose();
    for (const { pid } of await listSessions()) process.kill(pid);
    await rm(home, { recursive: true, force: true, maxRetries: 20, retryDelay: 250 });
  });

  const before = await service.status();
  assert.equal(before.bridge, "missing");
  assert.equal(before.connection, null);

  assert.equal((await service.connect()).ok, true);
  const connected = await service.status();
  assert.equal(connected.bridge, "installed");
  assert.equal(connected.connection?.objectCount, 3);

  // The app notices when the user closes Blender.
  const [session] = await listSessions();
  process.kill(session!.pid);
  for (let i = 0; i < 50 && (await service.status()).connection; i++) await new Promise((r) => setTimeout(r, 100));
  assert.equal((await service.status()).connection, null);
});
