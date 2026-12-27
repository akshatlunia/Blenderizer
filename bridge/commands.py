# SPDX-License-Identifier: GPL-3.0-or-later
"""Commands the app can call. All of them run on Blender's main thread."""

import contextlib
import io
import json
import linecache
import re
import traceback

import bpy

SCRIPT_NAME = "<script>"
MAX_OUTPUT = 20_000

# These would remove the bridge or close Blender in the middle of a request.
BLOCKED_CALLS = {
    "read_factory_settings": "It would disable the bridge. To empty the scene, delete the objects instead.",
    "read_factory_userpref": "It would disable the bridge.",
    "quit_blender": "It would close the user's Blender.",
}


class CommandError(Exception):
    def __init__(self, code, message):
        super().__init__(message)
        self.code = code


def find_viewport():
    """The largest 3D viewport as (window, area, region), or None."""
    found = [
        (window, area)
        for window in bpy.context.window_manager.windows
        for area in window.screen.areas
        if area.type == "VIEW_3D"
    ]
    if not found:
        return None
    window, area = max(found, key=lambda item: item[1].width * item[1].height)
    return window, area, next(region for region in area.regions if region.type == "WINDOW")


@contextlib.contextmanager
def ui_context():
    """Timers run without a window, but most operators need one."""
    viewport = find_viewport()
    if viewport:
        window, area, region = viewport
        override = {"window": window, "screen": window.screen, "area": area, "region": region}
    else:
        window = bpy.context.window_manager.windows[0]
        override = {"window": window, "screen": window.screen}
    with bpy.context.temp_override(**override):
        yield


def _json_or_repr(value):
    try:
        json.dumps(value, allow_nan=False)
        return value
    except (TypeError, ValueError):
        return repr(value)


def _shorten(text):
    if len(text) <= MAX_OUTPUT:
        return text
    return text[:MAX_OUTPUT] + f"\n... {len(text) - MAX_OUTPUT} more characters not shown"


def _script_error(ex):
    """Traceback without the bridge's own frames."""
    tb = ex.__traceback__
    while tb and tb.tb_frame.f_code.co_filename != SCRIPT_NAME:
        tb = tb.tb_next
    return "".join(traceback.format_exception(type(ex), ex, tb)).strip()


def _undo_once():
    try:
        return bpy.ops.ed.undo() == {"FINISHED"}
    except RuntimeError:  # nothing left to undo
        return False


def run_python(code, label="Blenderizer step", read_only=False):
    """Run a script as one undo step. If it fails, take back what it did.

    `read_only` scripts add no undo step, so "undo" keeps meaning "undo the
    last change".
    """
    for name, reason in BLOCKED_CALLS.items():
        if re.search(rf"\b{name}\b", code):
            return {"ok": False, "output": "", "error": f"{name} is not allowed. {reason}", "rolledBack": False}

    output = io.StringIO()
    namespace = {"__name__": "__blenderizer__", "bpy": bpy}
    linecache.cache[SCRIPT_NAME] = (len(code), None, code.splitlines(keepends=True), SCRIPT_NAME)
    error = None
    try:
        with ui_context(), contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            exec(compile(code, SCRIPT_NAME, "exec"), namespace)
    except BaseException as ex:  # includes sys.exit(), which would close Blender
        error = _script_error(ex)

    rolled_back = False
    if not read_only:
        with ui_context():
            bpy.ops.ed.undo_push(message=label)
            if error:
                rolled_back = _undo_once()

    response = {"ok": error is None, "output": _shorten(output.getvalue())}
    if error:
        response.update(error=_shorten(error), rolledBack=rolled_back)
    else:
        response["result"] = _json_or_repr(namespace.get("result"))
    return response


def undo(steps=1):
    done = 0
    with ui_context():
        while done < steps and _undo_once():
            done += 1
    return {"undone": done}


def _round(values):
    return [round(value, 4) for value in values]


def _describe(obj):
    info = {
        "name": obj.name,
        "type": obj.type,
        "location": _round(obj.matrix_world.translation),
        "rotationDegrees": _round(value * 57.29577951308232 for value in obj.matrix_world.to_euler()),
        "dimensions": _round(obj.dimensions),
        "visible": obj.visible_get(),
        "selected": obj.select_get(),
        "parent": obj.parent.name if obj.parent else None,
        "materials": [slot.material.name for slot in obj.material_slots if slot.material],
        "modifiers": [f"{modifier.name} ({modifier.type})" for modifier in obj.modifiers],
    }
    if obj.type == "MESH":
        if obj.mode == "EDIT":
            obj.update_from_editmode()
        info["vertices"] = len(obj.data.vertices)
        info["faces"] = len(obj.data.polygons)
    return info


def get_scene(limit=200):
    with ui_context():
        context = bpy.context
        context.view_layer.update()
        objects = context.view_layer.objects
        units = context.scene.unit_settings
        return {
            "file": bpy.data.filepath or None,
            "unsavedChanges": bpy.data.is_dirty,
            "scene": context.scene.name,
            "mode": context.mode,
            "units": {"system": units.system, "scale": units.scale_length},
            "activeObject": objects.active.name if objects.active else None,
            "objectCount": len(objects),
            "objects": [_describe(obj) for obj in objects[:limit]],
        }


from . import views  # noqa: E402  (views uses the helpers above)

COMMANDS = {
    "get_scene": get_scene,
    "run_python": run_python,
    "undo": undo,
    "view_model": views.view_model,
    "screenshot_editor": views.screenshot_editor,
}
