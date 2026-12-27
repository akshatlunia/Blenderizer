import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type TestContext, test } from "node:test";
import { compareVersions, installedBridgeVersion } from "../../src/blender/install.ts";
import { listSessions } from "../../src/blender/sessions.ts";

async function temporaryDir(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "blenderizer-unit-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("compares versions by number, not by text", () => {
  assert.ok(compareVersions("5.10", "5.9") > 0);
  assert.ok(compareVersions("4.4", "4.5") < 0);
  assert.equal(compareVersions("5.3", "5.3.0"), 0);
});

test("lists running sessions newest first and removes dead ones", async (t) => {
  const dir = await temporaryDir(t);
  const save = (name: string, data: object) => writeFile(join(dir, name), JSON.stringify(data));
  await save("1.json", { pid: process.pid, startedAt: 1 });
  await save("2.json", { pid: process.pid, startedAt: 2 });
  await save("3.json", { pid: 2 ** 31 - 1, startedAt: 3 });
  await writeFile(join(dir, "4.json"), "{ half written");
  assert.deepEqual((await listSessions(dir)).map((s) => s.startedAt), [2, 1]);
  assert.ok(!(await readdir(dir)).includes("3.json"));
});

test("a missing sessions folder means no sessions", async (t) => {
  assert.deepEqual(await listSessions(join(await temporaryDir(t), "none")), []);
});

test("reads the installed bridge version from the Blender profile", async (t) => {
  const profile = await temporaryDir(t);
  const blender = { path: "blender.exe", version: "5.3" };
  const env = { BLENDER_USER_RESOURCES: profile };
  assert.equal(await installedBridgeVersion(blender, env), null);
  const folder = join(profile, "extensions", "user_default", "blenderizer_bridge");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "blender_manifest.toml"), 'schema_version = "1.0.0"\nversion = "0.0.9"\n');
  assert.equal(await installedBridgeVersion(blender, env), "0.0.9");
});
