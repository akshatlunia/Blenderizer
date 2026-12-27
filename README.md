# Blenderizer

A Windows app for building models in Blender by describing them. An LLM does the work in the Blender window you have open.

**Status: early development.** The app can install its bridge into Blender, open Blender and connect to it. Chat is not built yet. See [the plan](docs/PLAN.md).

## Requirements

- Windows on x86-64 or ARM64
- Blender 4.5 or later (tested with 5.3)

## Development

Needs Node.js 24 or later.

| Command | What it does |
|---|---|
| `npm install` | Install the tools |
| `npm start` | Build and open the app |
| `npm test` | Fast tests, without Blender |
| `npm run test:blender` | Tests against a real Blender. A Blender window opens for a few seconds |
| `npm run typecheck` | Check the types |
| `npm run dist` | Build the installer, for both x86-64 and ARM64, into `release/` |

The Blender tests use a temporary Blender profile, so your own settings are not touched. If Blender is not found, set `BLENDERIZER_BLENDER` to the full path of `blender.exe`.

## How it fits together

| Folder | Contents |
|---|---|
| `bridge/` | The Blender extension, in Python. It runs commands on Blender's main thread |
| `src/blender/` | Finds, installs into, starts and talks to Blender |
| `src/main/` | The app's main process |
| `src/renderer/` | The window |

The bridge accepts connections only from this computer, and only with a random token that changes each time Blender starts. The protocol is described in [bridge/server.py](bridge/server.py).

Scripts sent through the bridge can do anything your Windows account can. They are not sandboxed.

## Licence

[GPL-3.0-or-later](LICENSE)
