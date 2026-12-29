# Blenderizer

A Windows app for building models in Blender by describing them. An LLM does the work in the Blender window you have open.

**Status: early development.** You can chat with Claude, ChatGPT or a local model and it builds in Blender. It can look things up on the web, go back to how the scene was before any request, reopen earlier chats and export for game engines. See [the plan](docs/PLAN.md).

## Requirements

- Windows on x86-64 or ARM64
- Blender 4.5 or later (tested with 5.3)
- One of:
  - an API key for Claude or OpenAI. These are billed by use, separately from a Claude or ChatGPT subscription
  - a local model server with an OpenAI-compatible address, such as Ollama, LM Studio or llama.cpp. The model must support tools and should support pictures. Give it a context length of at least 32,000 tokens

Small local models get Blender's functions wrong often, so expect rough results from them.

## Install

**With the setup wizard:** open `Blenderizer-Setup-<version>.exe` and follow the steps. It works on both kinds of computer and does not need Node.js. Windows may warn that the publisher is unknown, because the installer is not signed. Choose **More info**, then **Run anyway**.

**From the source code:** clone or download this repository and double-click `install.cmd`. It builds the wizard for your computer and opens it. If Node.js 24 or later is missing, it downloads a copy into the `.tools` folder and leaves the rest of your computer alone.

To remove the app, use **Installed apps** in Windows Settings. Your chats and settings stay in `%APPDATA%\Blenderizer`.

## Privacy and safety

- API keys are encrypted with Windows' own protection and are only sent to the provider they belong to.
- Your messages, the scene's object list, scripts and pictures of the model go to the provider you choose. The model can also take a picture of your whole Blender window. With a local model, all of this goes only to your server.
- Web search is on by default and can be turned off under the AI model settings. Claude and ChatGPT search with their provider's own tool, which is billed for each search. A local model searches through [Tavily](https://tavily.com) with your own key.
- A local model reads pages in a hidden window of the app that keeps nothing afterwards and cannot reach your computer or home network. It only opens addresses that came from you, a search or a page it has read. Sites that check for a human, such as Blender's own documentation, refuse it.
- When a chat gets long, the model's copy of the older messages is replaced by a summary, so that it can go on. Claude and OpenAI do this themselves, and the app does it for local models. The chat you see stays complete.
- Chats are saved on this computer only, in `%APPDATA%\Blenderizer\chats`, and are not encrypted. Each keeps the pictures the model looked at and the last 10 copies of your scene. When a chat ends, you can keep or delete these files.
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
| `npm run test:web` | Tests of the hidden browser. Set `BLENDERIZER_TEST_PAGE` to also read a real page |
| `npm run typecheck` | Check the types |
| `npm run dist` | Build the setup wizard to share, for both x86-64 and ARM64, into `release/` |

The Blender tests use a temporary Blender profile, so your own settings are not touched. If Blender is not found, set `BLENDERIZER_BLENDER` to the full path of `blender.exe`.

## How it fits together

| Folder | Contents |
|---|---|
| `bridge/` | The Blender extension, in Python. It runs commands on Blender's main thread |
| `src/blender/` | Finds, installs into, starts and talks to Blender |
| `src/llm/` | One adapter for each provider, behind one interface |
| `src/agent/` | The loop, the tools, the instructions to the model and the permission check |
| `src/web/` | Web search for local models, and the rules for which addresses may be opened |
| `src/main/` | The app's main process: window, settings, saved chats and web pages |
| `src/renderer/` | The window |
| `installer/` | Additions to the setup wizard |

The bridge accepts connections only from this computer, and only with a random token that changes each time Blender starts. The protocol is described in [bridge/server.py](bridge/server.py).

Scripts that run in Blender can do anything your Windows account can. They are not sandboxed.

## Licence

[GPL-3.0-or-later](LICENSE)
