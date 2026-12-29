// Saved copies of the open scene, and exporting it.
//
// These run as scripts, not as bridge commands, so that they also work with
// an older bridge that is still running.
import type { BlenderClient } from "./client.ts";

/** Passes a value to Python. */
const py = (value: unknown) => `json.loads(${JSON.stringify(JSON.stringify(value))})`;

async function run<T>(client: BlenderClient, code: string, readOnly = true, label?: string): Promise<T> {
  const { ok, result, error } = await client.runPython(`import json, os\n${code}`, { readOnly, label }, 5 * 60_000);
  if (!ok) throw new Error(error?.trim().split("\n").at(-1) ?? "Blender could not do that.");
  return result as T;
}

export interface SavedCopy {
  /** The scene's own file, or null if it was never saved. */
  file: string | null;
  /** Whether the copy remembers that file's name. */
  named: boolean;
}

/**
 * Saves a copy without affecting the open file.
 *
 * Blender only stores a scene's file name in its own auto-saves. Without it, a
 * restored scene would take the name of the copy, and the user's next Ctrl+S
 * would go there. So the name is written into the empty space that Blender
 * keeps for it, right after the build number. If that space is not where it
 * should be, the copy is left alone.
 */
export function saveCopy(client: BlenderClient, path: string): Promise<SavedCopy> {
  return run(
    client,
    `
path = ${py(path)}
os.makedirs(os.path.dirname(path), exist_ok=True)
bpy.ops.wm.save_as_mainfile(filepath=path, copy=True, compress=False, relative_remap=False, check_existing=False)
original = bpy.data.filepath
named = False
if original:
    name = os.fsencode(original)
    with open(path, "r+b") as file:
        start = file.read(4_000_000)
        found = start.find(bpy.app.build_hash, max(start.find(b"GLOB"), 0))
        at = found + 16
        if found > 0 and start[at:at + 1024] == bytes(1024) and len(name) < 1024:
            file.seek(at)
            file.write(name)
            named = True
result = {"file": original or None, "named": named}`,
  );
}

/** Replaces the open scene with a saved copy. The user's own file is not written to. */
export async function restoreCopy(client: BlenderClient, path: string, { named }: SavedCopy): Promise<void> {
  // Opened as a "startup file", a scene has no file name, so saving asks for one.
  const open = named
    ? "bpy.ops.wm.recover_auto_save(filepath=path)"
    : "bpy.ops.wm.read_homefile(filepath=path, load_ui=False)";
  await run(client, `path = ${py(path)}\nif not os.path.exists(path): raise Exception("The saved copy is gone.")\n${open}`);
  // Blender takes a scene it has just opened for saved, and would close without a
  // warning. An undo step marks it as changed, once opening has finished.
  await run(client, "", false, "Blenderizer: go back");
}

export interface Exported {
  objects: number;
  faces: number;
  bytes: number;
}

/** Writes the named objects and their children, or everything visible, as a .glb file. */
export function exportGlb(client: BlenderClient, path: string, names?: string[]): Promise<Exported> {
  return run(
    client,
    `
path, names = ${py(path)}, ${py(names ?? null)}
if not hasattr(bpy.types, "EXPORT_SCENE_OT_gltf"):
    raise Exception("Blender's glTF add-on is turned off. Turn it on under Edit > Preferences > Add-ons.")
layer = bpy.context.view_layer
if names is None:
    wanted = [o for o in layer.objects if o.visible_get()]
else:
    missing = [n for n in names if n not in layer.objects]
    if missing:
        raise Exception("There is no object called " + ", ".join(missing) + ".")
    wanted = {child for n in names for child in [layer.objects[n], *layer.objects[n].children_recursive]}
    wanted = [o for o in layer.objects if o in wanted and o.visible_get()]
shapes = [o for o in wanted if o.type in {"MESH", "CURVE", "SURFACE", "FONT", "META"}]
if not shapes:
    raise Exception("There is no visible model to export.")

active = layer.objects.active
mode = active.mode if active else "OBJECT"
selected = [o for o in layer.objects if o.select_get()]
if mode != "OBJECT":
    bpy.ops.object.mode_set(mode="OBJECT")
try:
    for o in layer.objects:
        o.select_set(False)
    for o in wanted:
        if o.type not in {"CAMERA", "LIGHT"}:
            o.select_set(True)
    bpy.ops.export_scene.gltf(filepath=path, export_format="GLB", use_selection=True, export_apply=True)
finally:
    for o in layer.objects:
        o.select_set(o in selected)
    layer.objects.active = active
    if mode != "OBJECT":
        bpy.ops.object.mode_set(mode=mode)
graph = bpy.context.evaluated_depsgraph_get()
faces = 0
for o in shapes:
    shape = o.evaluated_get(graph)
    faces += len(shape.to_mesh().polygons)
    shape.to_mesh_clear()
result = {"objects": len(shapes), "faces": faces, "bytes": os.path.getsize(path)}`,
  );
}
