// Installs the packed bridge into a real Blender and drives its window.
// Uses a temporary Blender profile, so the user's own settings are not touched.
import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { BlenderClient } from "../../src/blender/client.ts";
import { findBlender, installBridge, installedBridgeVersion } from "../../src/blender/install.ts";
import { type Session, listSessions, waitForSession } from "../../src/blender/sessions.ts";

const zip = join(import.meta.dirname, "..", "..", "build", "blenderizer_bridge.zip");
const keepPictures = process.env.KEEP_PICTURES; // a folder to save the pictures in

let home: string;
let pictures: string;
let blender: ChildProcess;
let session: Session;
let client: BlenderClient;

const MUG = `
import math
for obj in list(bpy.data.objects):
    if obj.type == 'MESH':
        bpy.data.objects.remove(obj)
bpy.ops.mesh.primitive_cylinder_add(radius=1, depth=2, location=(0, 0, 1))
bpy.context.object.name = 'MugBody'
bpy.ops.mesh.primitive_torus_add(location=(1.1, 0, 1), rotation=(math.pi / 2, 0, 0), major_radius=.55, minor_radius=.12)
bpy.context.object.name = 'MugHandle'
print('built a mug')
result = len(bpy.data.objects)
`;

const names = async () => (await client.getScene()).objects.map((o) => o.name).sort();
const START = ["Camera", "Cube", "Light"];

before(async () => {
  home = await mkdtemp(join(tmpdir(), "blenderizer-test-"));
  pictures = keepPictures ?? join(home, "pictures");
  const profile = join(home, "profile");
  await mkdir(profile);
  process.env.BLENDERIZER_HOME = home;
  const env = { ...process.env, BLENDER_USER_RESOURCES: profile };

  const found = await findBlender();
  assert.ok(found, "These tests need Blender 4.5 or later. Set BLENDERIZER_BLENDER to its blender.exe.");
  await installBridge(found, zip, env);
  assert.ok(await installedBridgeVersion(found, env));
  assert.deepEqual(await listSessions(), [], "installing must not start a session");

  blender = spawn(found.path, ["--no-window-focus", "--window-geometry", "100", "100", "1280", "800"], {
    env,
    stdio: "ignore",
    windowsHide: true,
  });
  session = await waitForSession((s) => s.pid === blender.pid);
  client = await BlenderClient.connect(session);
});

after(async () => {
  client?.close();
  if (blender && blender.exitCode === null) {
    blender.kill();
    await once(blender, "exit");
  }
  if (home) await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
});

test("refuses a wrong token", async () => {
  await assert.rejects(BlenderClient.connect({ port: session.port, token: "wrong" }), { code: "unauthorized" });
});

test("ignores commands sent before the token", async () => {
  const socket = connect({ host: "127.0.0.1", port: session.port });
  socket.write('{"id":1,"method":"run_python","params":{"code":"bpy.data.objects.remove(bpy.data.objects[0])"}}\n');
  const [reply] = await once(socket, "data");
  assert.match(String(reply), /unauthorized/);
  await once(socket, "close");
  assert.deepEqual(await names(), START);
});

test("builds a mug and undoes it", async () => {
  assert.deepEqual(await names(), START);
  const built = await client.runPython(MUG, { label: "Build mug" });
  assert.deepEqual(built, { ok: true, output: "built a mug\n", result: 4 });
  assert.deepEqual(await names(), ["Camera", "Light", "MugBody", "MugHandle"]);

  // Looking must not count as a step to undo.
  await client.runPython("result = len(bpy.data.objects)", { readOnly: true });
  assert.deepEqual(await client.undo(), { undone: 1 });
  assert.deepEqual(await names(), START);
});

test("describes objects", async () => {
  const cube = (await client.getScene()).objects.find((o) => o.name === "Cube");
  assert.equal(cube?.type, "MESH");
  assert.deepEqual(cube?.dimensions, [2, 2, 2]);
  assert.equal(cube?.faces, 6);
});

test("takes back a script that fails halfway", async () => {
  const failed = await client.runPython("bpy.ops.mesh.primitive_cube_add()\nbpy.data.objects['Nope'].name = 'x'");
  assert.equal(failed.ok, false);
  assert.equal(failed.rolledBack, true);
  assert.match(failed.error!, /line 2[\s\S]*bpy\.data\.objects\['Nope'\][\s\S]*KeyError/);
  assert.doesNotMatch(failed.error!, /commands\.py/);
  assert.deepEqual(await names(), START);
});

test("takes back a script that fails in Edit Mode", async () => {
  const failed = await client.runPython(`
bpy.context.view_layer.objects.active = bpy.data.objects['Cube']
bpy.ops.object.mode_set(mode='EDIT')
bpy.ops.mesh.select_all(action='SELECT')
bpy.ops.mesh.subdivide(number_cuts=3)
raise ValueError('stop')`);
  assert.equal(failed.rolledBack, true);
  const scene = await client.getScene();
  assert.equal(scene.mode, "OBJECT");
  assert.equal(scene.objects.find((o) => o.name === "Cube")?.faces, 6);
});

test("survives scripts that would close Blender or the bridge", async () => {
  assert.match((await client.runPython("import sys\nsys.exit()")).error!, /SystemExit/);
  assert.match((await client.runPython("bpy.ops.wm.quit_blender()")).error!, /not allowed/);
  assert.match((await client.runPython("bpy.ops.wm.read_factory_settings()")).error!, /not allowed/);
  assert.match((await client.runPython("def (")).error!, /SyntaxError/);
  assert.deepEqual(await names(), START);
});

test("returns results that are not JSON as text", async () => {
  const run = (code: string) => client.runPython(code, { readOnly: true });
  assert.equal((await run("result = float('nan')")).result, "nan");
  assert.match(String((await run("result = bpy.data.objects['Cube']")).result), /Cube/);
  assert.equal((await run("print('ü' * 30000)")).output.slice(0, 3), "üüü");
});

test("rejects unknown methods and bad parameters", async () => {
  await assert.rejects(client.request("format_disk"), { code: "unknown_method" });
  await assert.rejects(client.request("undo", { nonsense: 1 }), { code: "bad_params" });
  const shot = { angle: "front" as const, path: join(pictures, "x.jpg") };
  await assert.rejects(client.viewModel({ shots: [shot], objects: ["Nope"] }), { code: "not_found" });
  await assert.rejects(client.viewModel({ shots: [{ ...shot, path: "x.jpg" }] }), { code: "bad_params" });
});

test("draws the model without disturbing the user's view", async () => {
  await client.runPython(MUG);
  const look = `s = bpy.context.space_data
r = s.region_3d
result = [s.shading.type, s.overlay.show_overlays, r.view_distance, list(r.view_rotation), len(bpy.data.images)]`;
  const before = await client.runPython(look, { readOnly: true });
  const angles = ["front", "right", "top", "perspective"] as const;
  const shots = angles.map((angle) => ({ angle, path: join(pictures, `${angle}.jpg`) }));
  const { files } = await client.viewModel({ shots });
  const images = await Promise.all(files.map((file) => readFile(file)));
  for (const image of images) assert.equal(image.readUInt16BE(0), 0xffd8, "is a JPEG");
  assert.equal(new Set(images.map((image) => image.toString("base64"))).size, 4, "each angle looks different");
  assert.deepEqual(await client.runPython(look, { readOnly: true }), before);
  assert.deepEqual(await client.undo(), { undone: 1 });
});

// Blender prepares its shaders the first time, which can take over a minute.
test("draws materials", async () => {
  const red = `m = bpy.data.materials.new('Red')
m.use_nodes = True
m.node_tree.nodes['Principled BSDF'].inputs['Base Color'].default_value = (.8, .02, .02, 1)
bpy.data.objects['Cube'].data.materials.clear()
bpy.data.objects['Cube'].data.materials.append(m)`;
  assert.equal((await client.runPython(red)).error, undefined);
  const path = join(pictures, "material.jpg");
  await client.viewModel({ shots: [{ angle: "perspective", path }], shading: "material" });
  const middle = `i = bpy.data.images.load(${JSON.stringify(path)})
w, h = i.size
at = 4 * (h // 2 * w + w // 2)
result = list(i.pixels[at:at + 3])
bpy.data.images.remove(i)`;
  const [r, g, b] = (await client.runPython(middle, { readOnly: true })).result as number[];
  assert.ok(r! > 2 * g! && r! > 2 * b!, `expected red, got ${r}, ${g}, ${b}`);
  await client.undo();
});

test("explains when no 3D viewport is open, and still runs scripts", async () => {
  const swap = (from: string, to: string) => `for area in bpy.context.window.screen.areas:
    if area.type == '${from}':
        area.type = '${to}'`;
  await client.runPython(swap("VIEW_3D", "CONSOLE"), { readOnly: true });
  const shots = [{ angle: "front" as const, path: join(pictures, "none.jpg") }];
  await assert.rejects(client.viewModel({ shots }), { code: "no_viewport" });
  assert.equal((await client.runPython("bpy.ops.mesh.primitive_cube_add()")).ok, true);
  assert.deepEqual(await client.undo(), { undone: 1 });
  await client.runPython(swap("CONSOLE", "VIEW_3D"), { readOnly: true });
  assert.deepEqual(await names(), START);
});

test("takes a screenshot of the editor", async () => {
  const { file } = await client.screenshotEditor(join(pictures, "editor.png"));
  assert.equal((await readFile(file)).readUInt32BE(0), 0x89504e47);
});

test("says when it is busy, and drops work from a client that left", async () => {
  const slow = client.runPython("import time; time.sleep(1.5)", { readOnly: true });
  const leaving = await BlenderClient.connect(session);
  const abandoned = leaving.runPython("bpy.ops.mesh.primitive_cube_add()").catch((error) => error.code);
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal((await client.ping()).busyWith, "run_python");
  leaving.close();
  assert.equal(await abandoned, "closed");
  await slow;
  assert.deepEqual(await names(), START);
});

test("keeps working after a file is saved and reopened", async () => {
  const file = join(home, "saved.blend");
  const reopen = `p = ${JSON.stringify(file)}
bpy.ops.wm.save_as_mainfile(filepath=p)
bpy.ops.wm.open_mainfile(filepath=p)`;
  assert.equal((await client.runPython(reopen)).ok, true);
  const scene = await client.getScene();
  assert.equal(scene.file?.toLowerCase(), file.toLowerCase());
  assert.equal(scene.objectCount, 3);
});

test("ends the session when Blender closes", async () => {
  const closed = once(client, "close");
  // The bridge refuses to quit Blender, so ask for it from a timer.
  await client.runPython("bpy.app.timers.register(getattr(bpy.ops.wm, 'quit_' + 'blender'), first_interval=0.1)", {
    readOnly: true,
  });
  await closed;
  if (blender.exitCode === null) await once(blender, "exit");
  assert.deepEqual(await listSessions(), []);
});
