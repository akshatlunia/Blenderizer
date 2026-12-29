// Saved copies and exports, in a real Blender.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { after, before, test } from "node:test";
import type { BlenderClient } from "../../src/blender/client.ts";
import { exportGlb, restoreCopy, saveCopy } from "../../src/blender/files.ts";
import { type TestBlender, openTestBlender } from "./test-blender.ts";

let blender: TestBlender;
let client: BlenderClient;
before(async () => {
  blender = await openTestBlender();
  ({ client } = blender);
  await client.getScene(); // as the app does. An edit as the very first command is not marked as a change
});
after(() => blender?.close());

const names = async () => (await client.getScene()).objects.map((o) => o.name).sort();
/** Blender marks a change a moment after it is made. */
const warnsBeforeClosing = async () => {
  for (let i = 0; i < 20; i++) {
    if ((await client.getScene()).unsavedChanges) return true;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  return false;
};
const run = async (code: string, readOnly = false) => {
  const { ok, error, result } = await client.runPython(code, { readOnly });
  assert.ok(ok, error);
  return result;
};

test("puts back a scene that was never saved", async () => {
  await run("bpy.data.objects['Cube'].name = 'Mug \u00fc \u{1f600}'");
  const path = join(blender.home, "copies \u00fc", "a.blend");
  const copy = await saveCopy(client, path);
  assert.deepEqual(copy, { file: null, named: false });
  assert.ok(await warnsBeforeClosing());

  await run("for o in list(bpy.data.objects): bpy.data.objects.remove(o)");
  await restoreCopy(client, path, copy);
  assert.deepEqual(await names(), ["Camera", "Light", "Mug \u00fc \u{1f600}"]);
  const scene = await client.getScene();
  assert.equal(scene.file, null, "saving asks for a name, instead of writing to the copy");
  assert.ok(await warnsBeforeClosing());
  await run("bpy.data.objects['Light'].name = 'Lamp'"); // still works as usual
  assert.deepEqual(await client.undo(), { undone: 1 });
});

test("puts back a saved file under its own name, without writing to it", async () => {
  const folder = join(blender.home, "work \u00fc");
  await mkdir(folder);
  const file = join(folder, "mug.blend");
  await run(`import json
file, picture = json.loads(${JSON.stringify(JSON.stringify([file, join(folder, "picture.png")]))})
image = bpy.data.images.new('Picture', 8, 8)
image.filepath_raw = picture
image.file_format = 'PNG'
image.save()
image.source = 'FILE'
image.use_fake_user = True
bpy.ops.wm.save_as_mainfile(filepath=file)
image.filepath = '//picture.png'
bpy.ops.wm.save_mainfile()`);
  const original = await readFile(file);
  // An unsaved change, in Edit Mode, belongs in the copy.
  await run(`mug = next(o for o in bpy.data.objects if o.type == 'MESH')
bpy.context.view_layer.objects.active = mug
mug.select_set(True)
bpy.ops.object.mode_set(mode='EDIT')
bpy.ops.mesh.select_all(action='SELECT')
bpy.ops.mesh.subdivide()`);
  const path = join(blender.home, "copies", "b.blend");
  const copy = await saveCopy(client, path);
  assert.equal(copy.named, true);
  assert.equal(copy.file?.toLowerCase(), file.toLowerCase());

  await run("bpy.ops.object.mode_set(mode='OBJECT')\nfor o in list(bpy.data.objects): bpy.data.objects.remove(o)");
  await restoreCopy(client, path, copy);
  const scene = await client.getScene();
  assert.equal(scene.file?.toLowerCase(), file.toLowerCase());
  assert.ok(await warnsBeforeClosing());
  assert.equal(scene.objects.find((o) => o.type === "MESH")?.faces, 24);
  assert.equal(await run("image = bpy.data.images['Picture']\nimage.reload()\nresult = image.size[0]", true), 8, "linked pictures are still found");
  assert.deepEqual(await readFile(file), original);

  await restoreCopy(client, path, { ...copy, named: false });
  assert.equal((await client.getScene()).file, null, "an unmarked copy opens without a name");
  await assert.rejects(restoreCopy(client, join(blender.home, "none.blend"), copy), /copy is gone/);
});

test("exports a model for game engines", async () => {
  await run(`for o in list(bpy.data.objects): bpy.data.objects.remove(o)
bpy.ops.mesh.primitive_cube_add()
body = bpy.context.object
body.name = 'Body'
body.modifiers.new('Smooth', 'SUBSURF').levels = 1
m = bpy.data.materials.new('Red')
m.use_nodes = True
next(n for n in m.node_tree.nodes if n.type == 'BSDF_PRINCIPLED').inputs['Base Color'].default_value = (.8, 0, 0, 1)
body.data.materials.append(m)
bpy.ops.mesh.primitive_uv_sphere_add()
bpy.context.object.name = 'Knob'
bpy.context.object.parent = body
bpy.ops.mesh.primitive_cone_add()
bpy.context.object.name = 'Hidden'
bpy.context.object.hide_set(True)
bpy.ops.mesh.primitive_torus_add()
bpy.context.object.name = 'Ring'
bpy.ops.object.light_add()
bpy.context.view_layer.objects.active = bpy.data.objects['Ring']
bpy.data.objects['Ring'].select_set(True)
bpy.ops.object.mode_set(mode='EDIT')`);
  const look = "result = [bpy.context.mode, bpy.context.view_layer.objects.active.name, sorted(o.name for o in bpy.context.view_layer.objects if o.select_get())]";
  const before = await run(look, true);
  const read = async (path: string) => {
    const file = await readFile(path);
    assert.equal(file.toString("latin1", 0, 4), "glTF");
    return JSON.parse(file.toString("utf8", 20, 20 + file.readUInt32LE(12)));
  };

  const all = join(blender.home, "all \u00fc.glb");
  const saved = await exportGlb(client, all);
  assert.equal(saved.objects, 3);
  assert.equal(saved.faces, 24 + 512 + 576);
  const model = await read(all);
  assert.deepEqual(model.nodes.map((n: any) => n.name).sort(), ["Body", "Knob", "Ring"]);
  assert.deepEqual(model.materials.map((m: any) => m.name), ["Red"]);
  assert.ok(Math.abs(model.materials[0].pbrMetallicRoughness.baseColorFactor[0] - 0.8) < 0.001);
  assert.ok(model.accessors.some((a: any) => a.type === "SCALAR" && a.count === 24 * 6), "the modifier is applied");

  const some = join(blender.home, "some.glb");
  assert.equal((await exportGlb(client, some, ["Body"])).objects, 2);
  assert.deepEqual((await read(some)).nodes.map((n: any) => n.name).sort(), ["Body", "Knob"], "children come along");
  assert.deepEqual(await run(look, true), before, "selection and mode are as they were");
  await assert.rejects(exportGlb(client, some, ["Nope"]), /no object called Nope/);
  await assert.rejects(exportGlb(client, some, ["Hidden"]), /no visible model/);
  if (process.env.KEEP_PICTURES) await writeFile(join(process.env.KEEP_PICTURES, "all.glb"), await readFile(all));
});
