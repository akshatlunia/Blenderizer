# SPDX-License-Identifier: GPL-3.0-or-later
"""Pictures of the model and of the editor."""

import contextlib
import math
import os

import bpy
import gpu
from mathutils import Euler, Matrix, Vector

from . import commands

FIELD_OF_VIEW = math.radians(40)
JPEG_QUALITY = 85

# (azimuth, elevation) in degrees. Azimuth 0 looks at the front, as Numpad 1 does.
ANGLES = {
    "front": (0, 0),
    "right": (90, 0),
    "back": (180, 0),
    "left": (-90, 0),
    "top": (0, 90),
    "bottom": (0, -90),
    "perspective": (35, 25),
}


def _bounds(names):
    """Centre and radius of a sphere around the named (or all visible) objects."""
    view_layer = bpy.context.view_layer
    if names:
        missing = [name for name in names if name not in view_layer.objects]
        if missing:
            raise commands.CommandError("not_found", f"no such object: {', '.join(missing)}")
        objects = [view_layer.objects[name] for name in names]
    else:
        objects = [obj for obj in view_layer.objects if obj.visible_get() and obj.type not in {"CAMERA", "LIGHT", "EMPTY"}]
    corners = [obj.matrix_world @ Vector(corner) for obj in objects for corner in obj.bound_box]
    if not corners:
        return Vector((0, 0, 0)), 1.0
    low = Vector(tuple(map(min, zip(*corners))))
    high = Vector(tuple(map(max, zip(*corners))))
    return (low + high) / 2, max((high - low).length / 2, 1e-3)


def _matrices(centre, radius, angle, width, height):
    azimuth, elevation = angle
    aspect = width / height
    slope = math.tan(FIELD_OF_VIEW / 2)  # vertical
    narrowest = math.atan(slope * min(aspect, 1.0))
    distance = radius / math.sin(narrowest) * 1.05
    near, far = max(distance - radius * 1.5, distance * 0.01), distance + radius * 20

    rotation = Euler((math.radians(90 - elevation), 0, math.radians(azimuth))).to_matrix().to_4x4()
    camera = Matrix.Translation(centre) @ rotation @ Matrix.Translation((0, 0, distance))
    projection = Matrix((
        (1 / (slope * aspect), 0, 0, 0),
        (0, 1 / slope, 0, 0),
        (0, 0, -(far + near) / (far - near), -2 * far * near / (far - near)),
        (0, 0, -1, 0),
    ))
    return camera.inverted(), projection


@contextlib.contextmanager
def _viewport_look(space, shading, overlays):
    """Change how the viewport draws, then restore it before Blender redraws."""
    before = space.shading.type, space.overlay.show_overlays
    space.shading.type = shading
    space.overlay.show_overlays = overlays
    try:
        yield
    finally:
        space.shading.type, space.overlay.show_overlays = before


def _draw(space, region, view, projection, width, height, path):
    offscreen = gpu.types.GPUOffScreen(width, height)
    try:
        offscreen.draw_view3d(
            bpy.context.scene, bpy.context.view_layer, space, region, view, projection, do_color_management=True,
        )
        with offscreen.bind():
            pixels = gpu.state.active_framebuffer_get().read_color(0, 0, width, height, 4, 0, "FLOAT")
    finally:
        offscreen.free()
    pixels.dimensions = width * height * 4

    image = bpy.data.images.new("Blenderizer view", width, height)
    try:
        image.pixels.foreach_set(pixels)
        image.file_format = "JPEG"
        image.save(filepath=path, quality=JPEG_QUALITY)
    finally:
        bpy.data.images.remove(image)


def _absolute(path):
    if not os.path.isabs(path):
        raise commands.CommandError("bad_params", "file paths must be absolute")
    os.makedirs(os.path.dirname(path), exist_ok=True)
    return path


def view_model(shots, objects=None, shading="solid", overlays=False, width=768, height=576):
    """Draw the model off-screen. `shots` is a list of {"angle", "path"}, where
    angle is a name from ANGLES or [azimuth, elevation] in degrees."""
    modes = {"solid": "SOLID", "material": "MATERIAL"}
    if shading not in modes:
        raise commands.CommandError("bad_params", f"shading must be one of: {', '.join(modes)}")
    if not (16 <= width <= 4096 and 16 <= height <= 4096):
        raise commands.CommandError("bad_params", "width and height must be between 16 and 4096")
    angles = []
    for shot in shots:
        angle = shot["angle"]
        if isinstance(angle, str):
            if angle not in ANGLES:
                raise commands.CommandError("bad_params", f"angle must be one of: {', '.join(ANGLES)}")
            angle = ANGLES[angle]
        angles.append((angle, _absolute(shot["path"])))

    if not commands.find_viewport():
        raise commands.CommandError("no_viewport", "Blender has no 3D viewport open. Switch to the Layout workspace.")
    with commands.ui_context():
        bpy.context.view_layer.update()
        space, region = bpy.context.space_data, bpy.context.region
        centre, radius = _bounds(objects)
        with _viewport_look(space, modes[shading], overlays):
            for angle, path in angles:
                view, projection = _matrices(centre, radius, angle, width, height)
                _draw(space, region, view, projection, width, height, path)
    return {"files": [path for _angle, path in angles]}


def screenshot_editor(path):
    """Save the Blender window as the user sees it, as a PNG."""
    _absolute(path)
    with commands.ui_context():
        # Without this, the picture can predate the last command.
        bpy.ops.wm.redraw_timer(type="DRAW_WIN_SWAP", iterations=1)
        bpy.ops.screen.screenshot(filepath=path, check_existing=False)
    if not os.path.exists(path):
        raise commands.CommandError("failed", "Blender did not save the screenshot")
    return {"file": path}
