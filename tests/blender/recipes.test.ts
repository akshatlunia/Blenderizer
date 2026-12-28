// The examples given to local models have to work in the real Blender.
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { join } from "node:path";
import { checkScript } from "../../src/agent/approval.ts";
import { RECIPES } from "../../src/agent/recipes.ts";
import { type TestBlender, openTestBlender } from "./test-blender.ts";

let blender: TestBlender;
before(async () => void (blender = await openTestBlender()));
after(() => blender?.close());

test("every recipe runs without asking, and makes sound geometry", async () => {
  await blender.client.runPython("bpy.data.objects.remove(bpy.data.objects['Cube'])");
  for (const [title, code] of Object.entries(RECIPES)) {
    assert.deepEqual(checkScript(code), { reasons: [], unknownModules: [] }, title);
    const { ok, error } = await blender.client.runPython(code);
    assert.ok(ok, `${title}: ${error}`);
  }
  const { result } = await blender.client.runPython(
    `import bmesh
result = {}
for obj in bpy.data.objects:
    if obj.type != 'MESH': continue
    bm = bmesh.new(); bm.from_mesh(obj.data)
    result[obj.name] = [sum(not e.is_manifold for e in bm.edges), bm.calc_volume(signed=True) > 0, len(bm.faces)]
    bm.free()`,
    { readOnly: true },
  );
  const shapes = result as Record<string, [number, boolean, number]>;
  assert.deepEqual(Object.keys(shapes).sort(), ["Box", "Pipe", "Vase"]);
  for (const [name, [holes, outward]] of Object.entries(shapes)) assert.deepEqual([holes, outward], [0, true], `${name} ${JSON.stringify(shapes)}`);
  if (process.env.KEEP_PICTURES) {
    await blender.client.viewModel({ shading: "material", shots: [{ angle: [35, 35], path: join(process.env.KEEP_PICTURES, "recipes.jpg") }] });
  }
});
