import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SettingsStore } from "../../src/main/settings.ts";

const cipher = {
  isEncryptionAvailable: () => true,
  encryptString: (text: string) => Buffer.from([...Buffer.from(text)].reverse()),
  decryptString: (data: Buffer) => Buffer.from([...data].reverse()).toString(),
};

test("keeps keys encrypted on disk and out of the window", async (t) => {
  const folder = await mkdtemp(join(tmpdir(), "blenderizer-settings-"));
  t.after(() => rm(folder, { recursive: true }));
  const path = join(folder, "settings.json");

  const store = new SettingsStore(path, cipher);
  await store.load();
  assert.equal(store.view().provider, null);
  await store.use("claude", { model: "claude-opus-5-6", url: "", images: true, web: true, key: "sk-secret", searchKey: "tv-secret" });
  assert.ok(!(await readFile(path, "utf8")).includes("sk-secret"));
  assert.ok(!JSON.stringify(store.view()).includes("secret"));

  const reopened = new SettingsStore(path, cipher);
  await reopened.load();
  assert.equal(reopened.key("claude"), "sk-secret");
  assert.equal(reopened.key("claude", "searchKey"), "tv-secret");
  await reopened.setCleanUp("keep");
  assert.equal(reopened.view().cleanUp, "keep");
  assert.equal(reopened.view().provider, "claude");
  assert.equal(reopened.view().providers.claude.hasKey, true);

  await writeFile(path, "{ damaged");
  const damaged = new SettingsStore(path, cipher);
  await damaged.load();
  assert.equal(damaged.view().provider, null);
});

test("refuses to save a key it cannot encrypt", async () => {
  const store = new SettingsStore("unused", { ...cipher, isEncryptionAvailable: () => false });
  await assert.rejects(store.use("openai", { model: "m", url: "", images: true, web: true, key: "k", searchKey: "" }), /not saved/);
  assert.equal(store.view().provider, null);
});
