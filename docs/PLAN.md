# Blenderizer: plan

Status: agreed 2026-12-27. Milestones 1 to 3 and part of 4 and 5 are built, with the gaps listed under [Milestones](#milestones). See [README](../README.md).

Blenderizer is a desktop chat app. You describe a model, and an LLM builds it in the copy of Blender you have open, checking its own work by looking at the result. It does nothing except work with Blender.

## Requirements

- Works on the live, visible Blender window, not a hidden copy.
- Runs on OpenAI (API key), Claude (API key) or a local LLM through its chat endpoint.
- The LLM can see the model and the editor, and can search the web.
- Ships as an installable program for both x86-64 and ARM64.
- Needs no Blender knowledge from the user.

## How it controls Blender

Blender includes a Python interpreter that can do nearly everything the interface can. Blenderizer installs a small Blender extension, the **bridge**, that accepts commands from the app and runs them inside Blender.

```
+--------------- Blenderizer app ----------------+       +-------- Blender --------+
| Chat window                                    |       |                          |
|    |                                           |       |  Bridge extension        |
| Agent loop --- Tools --- Blender client -------+-------+-> socket thread          |
|    |                                           | local |      | queue              |
| Provider adapters: OpenAI / Claude / Local     | only  |  main thread runs it     |
+------------------------------------------------+       +--------------------------+
```

Blender's Python API is only safe on Blender's main thread. The bridge therefore receives commands on a background thread and queues them, and a Blender timer runs them on the main thread.

### What was tested

A throwaway version was run on 2026-12-27 against Blender 5.3.1 (native ARM64) on this machine.

| Question | Result |
|---|---|
| Can another process build geometry in a live Blender window? | Yes. Most calls took 35-130 ms; the first took about 4 s. |
| Do errors come back in a form the LLM can fix? | Yes, as a full Python traceback. |
| Can each step be undone? | Yes, if read-only calls do not add undo steps. |
| Can a step that fails halfway be rolled back? | Yes. |
| Can the bridge be installed without using Blender's interface? | Yes, from Blender's command line. It then starts with Blender. |
| Can the LLM see the model? | Yes, but not reliably with ordinary screenshots. See below. |

**Ordinary screenshots are not enough.** In the test, Blender's splash screen covered the model. Drawing the viewport off-screen avoided this, and also lets the LLM pick its angle without moving the user's view. Both methods will be tools: off-screen views for checking the model, and window screenshots for seeing the editor.

These are now automated tests of the real bridge (`npm run test:blender`). Not tested: x86-64 Blender, Blender versions other than 5.3.1, installing the bridge while Blender is open, and stopping a script that is already running.

Three script calls are refused because they would disable the bridge or close Blender: `read_factory_settings`, `read_factory_userpref` and `quit_blender`.

### Why not use Blender's own MCP add-on

Blender Lab publishes an official MCP add-on for Blender 5.1 and later. It would work, but the user has to set up the add-on, a server and an LLM client separately, which defeats the purpose of one installer. The bridge is also small, and owning it gives us undo, rollback and off-screen views. The official project is still a useful reference. Offering our tools over MCP could come later.

## Tools given to the LLM

The set is kept small because models choose better from a short list, especially local ones. Built so far: `get_scene`, `run_python`, `view_model`, `screenshot_editor`, `undo` and `export_model`, plus `web_search` and `web_fetch` for local models.

| Tool | Purpose |
|---|---|
| `get_scene` | List objects, sizes, materials, selection and mode |
| `run_python` | Run a script in Blender. This does most of the work |
| `view_model` | Off-screen images from one or more angles |
| `screenshot_editor` | The Blender window as the user sees it |
| `lookup_api` | Read API help from the running Blender, so it always matches the installed version |
| `check_model` | Report mesh problems: holes, flipped faces, polygon count, real-world size |
| `undo` | Step back |
| `export_model` | Export as glTF. The user picks the place in a Save window |
| `import_file` | Bring models into Blender |
| `render_image` | Final-quality picture |
| `web_search`, `web_fetch` | Find references and documentation |
| `ask_user` | Ask when the request is ambiguous |

The system prompt sets the working loop: inspect, make one change, look at it, fix it, continue. Local models also get a few worked examples, because they often misremember Blender's functions. An automated test runs the examples in a real Blender.

## LLM providers

All three share one internal interface, with an adapter for each.

| | OpenAI | Claude | Local |
|---|---|---|---|
| API | Responses API | Messages API | OpenAI-compatible `/v1/chat/completions` |
| Images from tools | Supported | Supported | Sent as a follow-up user message |
| Web search | Provider's built-in tool | Provider's built-in tool | Needs a separate search service |
| Default model | Chosen from the account's model list | `claude-opus-5-6` | Chosen from the server's model list |

- An OpenAI API key is billed separately from a ChatGPT subscription.
- Claude Opus 5.6 requires 30-day data retention on the API account.
- Local models vary widely. When a model is chosen, the app tests it with two small requests: one that needs a tool, and one that asks about a picture. Without tool calling a model cannot be used. Without image support it can work, but cannot check its results by eye.
- For local models, `web_search` calls a search service using the user's own key. The service is replaceable, because free allowances change often; Tavily is the first candidate. Without a key, search is off and everything else works.
- For local models, `web_fetch` reads pages with the app's built-in browser. See "Reading web pages".
- The user's default browser is never used. Source links open in a window inside the app.
- Changing the model starts a new chat. A saved chat continues exactly if the model, instructions and API key are the same as before. Otherwise the model is told in words what was said and done, because models cannot read each other's records.

## Reading web pages

Used by local models. Electron already contains Chromium, so this needs no key and no extra download.

1. The model asks for a page, usually one found by `web_search`.
2. The app loads it in a hidden window, waits for it to finish, and gives up after a time limit.
3. It extracts the main text, dropping menus and adverts, and shortens long pages to fit the model's context.
4. The model receives the text and the address. The chat shows which page was read.

Rules: the window uses an empty profile that is wiped afterwards, with no access to the app or its keys. Downloads, pop-ups and permission requests are refused, and so are addresses on this computer or the home network. Page text is marked as untrusted, so it is treated as information and not as instructions.

The model can only open addresses that came from the user, a search or a page it has read. Otherwise a page could trick it into sending something private as part of an address.

Limits: pages behind a login, paywall or "are you human" check fail, and the model is told so. In a test on 2026-12-28, Wikipedia worked and docs.blender.org refused with such a check. This makes `lookup_api` more important for local models.

## Images and storage

Measured on this machine at 768 x 576:

| Picture | Time |
|---|---|
| Solid view, simple mug (610 faces) | about 0.04 s, plus 0.04 s to save |
| Solid view, heavy scene (2 million faces) | about 0.05 s, plus 0.05 s to save |
| Material preview, either scene | about 0.3-0.4 s, after a slow first use |
| Full EEVEE render, mug | about 0.5 s, 1.8 s the first time |
| Full Cycles render, mug, 128 samples | about 16 s |

- `view_model` uses the solid view by default, and material preview only when colour or materials matter.
- The first material preview ever drawn took 76 s while Blender prepared its shaders, and Blender could not respond meanwhile. After a restart it took 1.2 s. First-run setup will do this once, with a progress message, and it may recur after a Blender or graphics driver update.
- Pictures are saved as JPEG at about 65 KB each, so 100 pictures take about 6.5 MB. PNG was two to five times larger.
- On Claude, one picture this size costs about 590 tokens. This matters more than the drawing time, so the prompt asks for a look after meaningful changes, not after every script.
- Each chat has its own folder for pictures and saved `.blend` copies. The `.blend` copies are the larger part: about 0.4 MB for a nearly empty scene and 120 MB for a million faces, taking about half a second. The newest 10 are kept.
- When a chat is closed, the user can delete these files or keep them. The choice can be remembered as always ask, always delete or always keep, and the size is shown. Exports and final renders are never deleted.
- A chat whose files were deleted can still be read, but its pictures and restore points are gone.

## Safety

`run_python` can do anything the user's account can, including deleting files. Text from a web page could also try to steer the LLM. Python inside Blender cannot be truly sandboxed, so the plan is to limit damage and keep the user informed:

- The bridge listens only on this computer and requires a random token that changes each session.
- Scripts that touch files, the network, other programs or Blender's settings, or that open another file, pause for approval. This check catches ordinary cases, not deliberate evasion.
- A copy of the scene is saved before each request, with one-click restore. The user's own file is never written to. A restored scene keeps its own file name, so that Ctrl+S does not go to the copy, and restoring can itself be undone.
- Every script is available to read in the chat.
- API keys are encrypted using Windows' own credential protection.

**Stop button:** it takes effect between steps. Blender cannot respond while it is busy with a long operation, so if it hangs, the app will offer to restart it from the last saved copy.

## Technology

**App: Electron with TypeScript.** OpenAI and Anthropic both have official TypeScript SDKs, chat interfaces with streaming text and images are straightforward, and the packaging tool targets both architectures. The cost is size: roughly 110 MB for each architecture. The app will use no architecture-specific native modules.

**Bridge: Python, standard library only.** The same file works on x86-64 and ARM64.

| Alternative | Why not |
|---|---|
| .NET | The strongest alternative: official SDKs and good ARM64 support, but more work for a rich chat interface |
| Tauri (Rust) | Much smaller installer, but no official OpenAI SDK for Rust and a heavier build setup |
| Python with Qt | One language throughout, but its packaging tools cannot build for the other architecture |

## Supporting x86-64 and ARM64

- Every release includes both. One installer of about 220 MB holds both and picks the right one. Separate installers would halve the download, but users would have to know which chip they have.
- The app and Blender are separate programs, so their architectures do not have to match.
- This machine covers ARM64. x86-64 needs its own test run, on a hosted build machine or a second PC. Emulation here is only a quick check.
- Installers are built from the first milestone, so packaging problems appear early.

## Milestones

1. **Foundation (built).** Bridge extension, Blender client, automated tests against a real Blender, and an empty app that installs on both architectures. *Done when a test script builds and undoes a mug through the installed bridge.*
2. **First useful version (built).** Chat window, agent loop, Claude, and the scene, script and view tools. *Done when "make me a coffee mug" gives a recognisable mug without help.*
3. **All providers (built, partly tested).** OpenAI, local endpoints, capability checks, settings and key storage. *Done when the same request runs on all three.* So far it has run on local models. Claude and OpenAI are tested only against stand-in servers, because a real request needs an API key.
4. **Trust and context (partly built).** Built: web search, saved chats, saved copies and restore, automatic summaries of long chats (tested only against stand-in servers). Still to do: API lookup, model checks, the toggle for step explanations. *Done when a request's changes to the scene can be reversed in one click.*
5. **Release.** Built: glTF export. Still to do: first-run setup that finds Blender and installs the bridge, rendered images, updates, licence notices for bundled libraries, installers on GitHub. *Done when someone else can install it and make a model unaided.*

## Not in the first version

Animation and rigging, AI mesh-generation services, several Blender windows at once, cloud sync, and team features.

## Defaults unless changed

- Blender 4.5 and later, with 5.3 as the main test version.
- The app starts Blender if it is not running.
- Chats are stored on this computer only, with no usage tracking.

## Decisions (2026-12-27)

- **App technology:** Electron with TypeScript.
- **Purpose:** game assets first, exported as glTF. Rendered images are also supported, so camera, lighting and materials matter as well as mesh quality.
- **Platform:** Windows only for now, on x86-64 and ARM64.
- **Web search:** OpenAI and Claude use their built-in search. Local models use a search service.
- **Distribution:** open source on GitHub, not sold. A signing certificate can be added later if Windows warnings become a problem.
- **Teaching:** a short plain-language explanation of each step, with a toggle.
- **Permission:** modelling scripts run freely. The app asks before a script touches files, the network or other programs.
- **Licence:** GPL-3.0-or-later for the whole repo.
- **Default browser:** not used. Local models read pages with the app's built-in browser.
- **Clean-up:** the user can delete a chat's pictures and saved copies when it ends.
