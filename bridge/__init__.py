# SPDX-License-Identifier: GPL-3.0-or-later
"""Blenderizer Bridge: lets the Blenderizer app run commands in this Blender."""

import bpy

from . import server


def register():
    # Blender also loads add-ons for command-line jobs, including the one that
    # installs this extension. There is no window to work in then.
    if not bpy.app.background:
        server.start()


def unregister():
    server.stop()
