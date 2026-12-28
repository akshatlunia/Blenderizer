import assert from "node:assert/strict";
import { test } from "node:test";
import { checkScript } from "../../src/agent/approval.ts";

const reasons = (code: string) => checkScript(code).reasons;

test("lets ordinary modelling scripts run", () => {
  const scripts = [
    "import bpy, bmesh\nfrom math import pi, sin\nimport numpy as np\nbpy.ops.mesh.primitive_cube_add(size=1)",
    "from mathutils import Vector\nbm = bmesh.new()\nbm.from_mesh(mesh)\nbm.free()",
    "import re\nre.compile('x')\nbpy.ops.object.modifier_apply(modifier='Bevel')",
    "bpy.ops.object.shade_auto_smooth()\nmat.node_tree.nodes['x'].inputs[0].default_value = 1",
    "# this opens the lid\nlid.rotation_euler.x = 1.2",
  ];
  for (const code of scripts) assert.deepEqual(checkScript(code), { reasons: [], unknownModules: [] }, code);
});

test("asks before touching files, the network or other programs", () => {
  const cases: [string, RegExp][] = [
    ["open('C:/notes.txt').read()", /files/],
    ["import shutil\nshutil.rmtree('C:/')", /files/],
    ["import bpy, os", /files/],
    ["x = 1; import os", /files/],
    ["import \\\n  os", /files/],
    ["  from pathlib import Path", /files/],
    ["bpy.ops.wm.save_as_mainfile()", /files/],
    ["bpy.ops.export_scene.gltf()", /files/],
    ["bpy.ops.wm.obj_import()", /files/],
    ["bpy.data.images.load('x.png')", /files/],
    ["bpy.context.scene.render.filepath = 'x'", /files/],
    ["import urllib.request", /network/],
    ["import requests as r", /network/],
    ["bpy.ops.wm.url_open(url='x')", /network/],
    ["import subprocess", /programs/],
    ["import os.path", /programs/],
    ["bpy.ops.wm.open_mainfile()", /another file/],
    ["bpy.ops.wm.read_homefile(use_empty=True)", /another file/],
    ["bpy.context.preferences.view.language = 'x'", /settings/],
    ["exec('x')", /cannot be checked/],
    ["__import__('o' + 's')", /cannot be checked/],
    ["bpy.app.timers.register(f)", /cannot be checked/],
  ];
  for (const [code, expected] of cases) assert.match(reasons(code).join("; "), expected, code);
});

test("names modules it does not know", () => {
  assert.deepEqual(checkScript("import bmath, scipy.spatial\nfrom foo.bar import baz").unknownModules, ["foo", "bmath", "scipy"]);
});
