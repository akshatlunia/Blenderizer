# Blenderizer

A Windows app for building models in Blender by describing them. An LLM does the work in the Blender window you have open.

**Status: early development.** You can chat with Claude, ChatGPT or a local model and it builds in Blender. Web search, saved chats, one-click restore and export are not built yet. See [the plan](docs/PLAN.md).

## Requirements

- Windows on x86-64 or ARM64
- Blender 4.5 or later (tested with 5.3)
- One of:
  - an API key for Claude or OpenAI. These are billed by use, separately from a Claude or ChatGPT subscription
  - a local model server with an OpenAI-compatible address, such as Ollama, LM Studio or llama.cpp. The model must support tools and should support pictures. Give it a context length of at least 32,000 tokens

Small local models get Blender's functions wrong often, so expect rough results from them.

## Privacy and safety

- API keys are encrypted with Windows' own protection and are only sent to the provider they belong to.
- Your messages, the scene's object list, scripts and pictures of the model go to the provider you choose. The model can also take a picture of your whole Blender window. With a local model, all of this goes only to your server.
- Chats are not saved. Pictures are deleted when a chat ends.
- The app asks before a script touches files, the network, other programs or Blender's settings, or opens another file. This is a check of the script's text. It catches ordinary cases, not a script written to get around it.

## Development

Needs Node.js 24 or later.

| Command | What it does |
|---|---|
| `npm install` | Install the tools |
| `npm start` | Build and open the app. Close the installed copy first, because only one can run |
| `npm test` | Fast tests, without Blender |
| `npm run test:blender` | Tests against a real Blender. Blender and app windows open for a few seconds. Close your own Blender first |
| `node tests/live/request.ts` | Sends one request to a real model and saves pictures of the result. Costs money with Claude and OpenAI. Usage is at the top of the file |
| `npm run typecheck` | Check the types |
| `npm run dist` | Build the installer, for both x86-64 and ARM64, into `release/` |

The Blender tests use a temporary Blender profile, so your own settings are not touched. If Blender is not found, set `BLENDERIZER_BLENDER` to the full path of `blender.exe`.

## How it fits together

| Folder | Contents |
|---|---|
| `bridge/` | The Blender extension, in Python. It runs commands on Blender's main thread |
| `src/blender/` | Finds, installs into, starts and talks to Blender |
| `src/llm/` | One adapter for each provider, behind one interface |
| `src/agent/` | The loop, the tools, the instructions to the model and the permission check |
| `src/main/` | The app's main process: window, settings and chat |
| `src/renderer/` | The window |

The bridge accepts connections only from this computer, and only with a random token that changes each time Blender starts. The protocol is described in [bridge/server.py](bridge/server.py).

Scripts that run in Blender can do anything your Windows account can. They are not sandboxed.

## Licence

[GPL-3.0-or-later](LICENSE)
