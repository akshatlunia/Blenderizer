// Worked examples for local models, which often misremember Blender's API.
// tests/blender/recipes.test.ts runs them in a real Blender.

export const RECIPES = {
  "Round object with walls (vase, bowl, bottle, wheel): draw half its outline, then spin it around Z": `
import bpy, bmesh, math
# (distance from the middle, height). Up the outside, over the rim, down the inside.
outline = [(0, 0), (0.05, 0), (0.07, 0.08), (0.04, 0.2), (0.035, 0.2), (0.064, 0.08), (0.045, 0.006), (0, 0.006)]
bm = bmesh.new()
verts = [bm.verts.new((r, 0, z)) for r, z in outline]
edges = [bm.edges.new(pair) for pair in zip(verts, verts[1:])]
bmesh.ops.spin(bm, geom=verts + edges, cent=(0, 0, 0), axis=(0, 0, 1), angle=2 * math.pi, steps=32)
bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=0.00001)
bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
mesh = bpy.data.meshes.new("Vase")
bm.to_mesh(mesh)
bm.free()
vase = bpy.data.objects.new("Vase", mesh)
bpy.context.collection.objects.link(vase)
mesh.shade_smooth()
mesh.set_sharp_from_angle(angle=math.radians(40))`,

  "Bent tube (pipe, cable, branch, loop): a curve with thickness, turned into a mesh": `
import bpy, bmesh
points = [(0.06, 0, 0.16), (0.11, 0, 0.15), (0.12, 0, 0.09), (0.066, 0, 0.05)]  # both ends slightly inside what they join
curve = bpy.data.curves.new("Pipe", "CURVE")
curve.dimensions = "3D"
curve.resolution_u = 6
curve.bevel_depth = 0.006  # thickness, as a radius
curve.bevel_resolution = 2
curve.use_fill_caps = True
spline = curve.splines.new("BEZIER")
spline.bezier_points.add(len(points) - 1)
for point, position in zip(spline.bezier_points, points):
    point.co = position
    point.handle_left_type = point.handle_right_type = "AUTO"
temporary = bpy.data.objects.new("Temporary", curve)
bpy.context.collection.objects.link(temporary)
mesh = bpy.data.meshes.new_from_object(temporary.evaluated_get(bpy.context.evaluated_depsgraph_get()))
bpy.data.objects.remove(temporary)
bpy.data.curves.remove(curve)
mesh.name = "Pipe"
bm = bmesh.new()
bm.from_mesh(mesh)
bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=0.00001)  # joins the end caps to the tube
bm.to_mesh(mesh)
bm.free()
pipe = bpy.data.objects.new("Pipe", mesh)
bpy.context.collection.objects.link(pipe)
mesh.shade_smooth()`,

  "Box with soft edges": `
import bpy
bpy.ops.mesh.primitive_cube_add(size=1, location=(0, 0, 0.1))
box = bpy.context.object
box.name = "Box"
box.scale = (0.4, 0.3, 0.2)  # width, depth, height in metres
bpy.ops.object.transform_apply(location=False, rotation=False, scale=True)
bevel = box.modifiers.new("Soft edges", "BEVEL")
bevel.width = 0.01
bevel.segments = 2`,

  "Colour": `
import bpy
material = bpy.data.materials.new("Red glaze")
material.use_nodes = True
shader = next(node for node in material.node_tree.nodes if node.type == "BSDF_PRINCIPLED")
shader.inputs["Base Color"].default_value = (0.5, 0.03, 0.02, 1)  # red, green, blue, opacity
shader.inputs["Roughness"].default_value = 0.3
shader.inputs["Metallic"].default_value = 0
bpy.data.objects["Vase"].data.materials.append(material)`,
};

export const recipesText = () =>
  `# Recipes that work in this version of Blender. Start from the closest one and change the shape, numbers and names to suit.\n${Object.entries(RECIPES)
    .map(([title, code]) => `\n${title}:${code}`)
    .join("\n")}`;
