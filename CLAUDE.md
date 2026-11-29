# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

# Manim AI – context for Claude Code

Desktop app (Windows + macOS, Tauri 2.11) in which a Claude agent turns a topic, instructions or a
script into a Manim Community Edition math animation, renders a preview locally, checks the frames,
and iterates with the user. Built by Krisz (Kardos Krisztián). UI language: Hungarian. Sibling apps:
Matekos Doksi and Prezi (same Tauri + vanilla JS + Vite stack, same NSIS/universal-dmg release setup).

This file replaces a long claude.ai planning/building conversation; everything decided there is below.

## Current status (v0.2.8)

- **Fixed in `0cbe10f`; the Windows and macOS builds both passed and v0.1.8 is published as a prerelease.** Cause: commit `5fdda46` (v0.1.8) put the v0.1.8
  files flattened into the repo ROOT, while `src-tauri/`, `engine/` and `src/` still held v0.1.7
  (so package.json said 0.1.8 but tauri.conf/Cargo said 0.1.7, plus a stray root
  `tauri.conf.json`/`Cargo.toml`). The changed files were moved to their real paths, exact duplicates
  deleted, and `download` (the lost `.gitignore`) renamed back. Only these files belong in the
  root: `package.json`, `package-lock.json`, `index.html`, `vite.config.js`, `update.json`,
  `README.md`, `CLAUDE.md`. When applying a zip, keep its folder structure.
- Earlier versions (0.1.0–0.1.5) built fine on Windows; Mac builds sometimes fail only because GitHub
  has no free macOS runner ("job was not acquired") – that is not a code problem, re-run it.

## Commands

- `npm install`, then `npm run tauri dev` – runs the app (Vite on port 1421, strictPort).
- `npm run dev` / `npm run build` first run `scripts/sync-version.mjs` (writes `_version.py`) and
  `scripts/fetch-uv.mjs` (uv into `src-tauri/binaries/`, gitignored), then Vite.
- `npm run tauri build -- --bundles nsis` (Windows) / `--target universal-apple-darwin --bundles app,dmg`
  (macOS) – what CI runs via tauri-action.
- No test suite, linter or formatter is configured. Engine checks are manual (see Testing tips).

## Architecture

```
src/ (vanilla JS + Vite)          window: setup wizard, chat, video stage, settings
src-tauri/src/
  setup.rs   first-run install: uv sidecar → Python 3.12 venv → engine+Manim → TinyTeX → self-test
  agent.rs   spawns `python -m manim_agent.bridge`, relays JSON lines (stdin ↔ `agent-event`)
  keys.rs    Anthropic API key in OS keychain (keyring crate, per-OS features)
  paths.rs   env dir (ASCII-safe!), projects in Documents/Manim AI/Projektek
engine/manim_agent/ (Python, bundled as a Tauri resource, installed into the private venv)
  bridge.py        JSON-lines protocol (documented at the top of the file); worker thread + cancel
  agent.py         Claude tool loop (write_scene / edit_scene), retries, cost accounting,
                   per-project system block (canvas, safe lanes, mode, style), safe-lane pixel check
  prompts/system_prompt.md   Manim CE cheat sheet + Hungarian notation rules (main quality lever)
  render_child.py  runs in its own process: canvas/style/template setup, Hungarian conventions
                   enforced in code, @@PROGRESS heartbeat protocol, @@RESULT line
  renderer.py      spawns render_child, parses progress, samples frames (PyAV)
  setup_tex.py     TinyTeX download + tlmgr packages, verified with kpsewhich
  selftest.py      renders a formula to prove the install works
  config.py        model, PRICES, ASPECTS, SAFE_LANES, MODES, style defaults
  sandbox.py       AST check of generated code (allowed imports only) – a guard rail, not a sandbox
  tweaks.py        manual editor: finds literal texts/formulas/colours/sizes/timings via AST and patches
                   only those characters (UTF-8 byte cols → str indexes); Agent.apply_manual re-renders
                   with no API call and leaves a one-line-per-change note for the model
scripts/fetch-uv.mjs     downloads uv 0.13.9 into src-tauri/binaries (universal binary on macOS via lipo)
scripts/sync-version.mjs writes package.json version into engine/manim_agent/_version.py
```

Models: `claude-sonnet-5-5` (default), `claude-opus-5-5`. Manim pinned to 0.22.1.

## Product decisions (keep these)

- Audience is fixed: Hungarian 12th graders preparing for the maths érettségi (system_prompt.md),
  so there is no audience selector.
- Hungarian math notation ALWAYS (rules in system_prompt.md): decimal comma (also enforced in code for
  DecimalNumber/axis labels), semicolons in coordinates/intervals, `\mathopen{]}a;\,b\mathclose{[}`,
  tg/ctg/arc tg, lg/ln, ℕ contains 0, Hungarian quotes „…”.
- Right angles: arc + dot, never a square. Enforced in render_child (Angle elbow=True → dot=True, and
  flipped to the 90° side if it measures > 180°).
- Vectors: one-letter vectors underlined (`\vec` is redefined to `\underline`), endpoint vectors
  `\overrightarrow{AB}`.
- Fonts: TeX Gyre Bonum for text (bundled, registered with manimpango) and TeX Gyre Bonum Math for
  formulas (XeLaTeX template, `.xdv`). Both are defaults; changeable in Settings → Stílus.
- Colour palette: user will choose later (defaults: Manim blue/yellow/red on black).
- Aspect ratio chosen per project on the start screen (16:9, 9:16, 1:1, 4:3); short side = 8 units.
- 9:16 safe lanes: top 2.5 %, bottom 16 % stay empty (TikTok/Reels UI); no right lane (Krisz's call).
  Model is told the safe area; every preview is pixel-checked; player shows an overlay.
- Start screen (middle column, before the first message): aspect, explanation mode,
  length (~15 s to 3-5 min), pace, colour theme, with a live sample. Length/pace become prompt hints
  (config.OPTION_HINTS); the theme (config.THEMES, mirrored in main.js) overrides the global style
  per project and is passed to render_child via the MANIM_AGENT_STYLE env var.
- Mode per project: full explanation vs animation only (start screen; later in the editor's Projekt tab).
- Colour palette (presets + background, text, 3 palette colours) is editable on the start screen and in
  the manual editor's Színek tab. Stored per project as `colors` in meta.json (config.clean_colors, on top of
  the theme). Changing it re-renders locally and remaps literal uses of the old palette/text colours in
  the code (Agent._remap_colors), since the model writes palette colours as `ManimColor("#...")`.
- Scene timeline ("Jelenetek és hang", src/timeline.js) looks like a video editor: ruler, scene clips,
  pauses, narration audio track. Scenes = `self.next_section("név")` (system prompt asks for them), or
  in older code, split at the waits. Per-scene speed and pauses are a render-time plan (meta.json
  `plan`, MANIM_AGENT_PLAN env var for render_child), keyed by scene index, never written into the
  code. Audio clips are copied into `<project>/audio/`, anchored to a scene + offset, played next to
  the silent preview in the UI, and mixed into the export with PyAV (audio.py). Clips can be cropped
  by dragging their ends (`trim_start` + `length`, 0 = to the end). Scene bars follow every pending
  length change: scene speed, whole-video speed, edited animation/pause durations; a scene's length
  field sets its speed. Space plays/pauses anywhere except while typing.
- UI is always dark (color-scheme dark, window theme Dark). Accent colour is #FF7A6E (`--accent` in
  style.css) for buttons, focus, selection and progress; yellow marks pending changes, green success.
- Side panels are resizable by dragging their inner edge (widths in localStorage, double-click resets).
  Projects can be pinned (meta.json `pinned`, listed first) and deleted; deleting asks first (dialog
  plugin `ask`, native on both OSes) and then removes the whole project folder for good (Project.delete).
- Project folders have Hungarian names: `Documents/Manim AI/Projektek/<name>/` with `Változatok`,
  `Előnézetek`, `Exportált videók`, `Hangok`, `Fedővideók`, `Gyorsítótár` (project.DIRS; code uses the
  English keys versions/renders/exports/audio/overlay/media via `Project.dir(key)`). Old English
  folders are renamed on first use. Inside `.manimai` zips the English keys stay (format 1).
- Sidebar: version number sits next to the "Manim AI" title; project row tools (pin/duplicate/delete)
  float over the title on hover instead of reserving a column, so titles use the full width.
- Sliders, checkboxes and radios use the accent colour (global `accent-color` + styled range track;
  main.js paintRange sets the filled part). The timeline play/pause button is a round accent circle.
- Progress bars: overall install progress on the setup page (only LaTeX reports a real %, the other
  steps creep forward by time) and a render progress bar on the live status line in the chat.
- Undo/redo (↶ ↷, Ctrl+Z, Ctrl+Y / Ctrl+Shift+Z) covers the pending editor/palette/timeline state and
  the audio clips (removed clips keep their files so undo can restore them). History clears when the
  changes are rendered. The colour palette lives at the top of the editor's Színek tab.
- Timeline editing: ✂ Vágó blade tool (C) cuts the clicked clip, S / "Vágás itt" cuts the selected clips
  (or everything under the playhead) at the playhead, Delete removes, Shift/Ctrl+click multi-selects.
  Scenes are not cuttable (they come from the code). A cut piece is a new item with the same file and
  id `<id>~xxxxx`; the engine accepts unknown ids when their file exists. Timeline undo/redo has its own
  ↶ ↷ buttons; clip saves are optimistic in the UI (main.js sendMedia) so quick steps never race.
- Overlay video track ("Fedővideó", plan `overlays`, files in `<project>/overlay/`): position x/y/w
  (fractions of the frame), optional chroma key (key_color, key_tol). Its sound becomes an audio clip
  with `src: "overlay"` and `link` ↔ the overlay; linked items always move, cut, trim and delete together.
  Preview draws overlays on a canvas over the video (timeline.js keyImage); export composites them with
  x264 in audio.compose using the same key formula (audio.key_alpha). Keep the two formulas in sync.
- Right-angle dot always takes the arc colour, also after set_color/set_stroke (render_child).
  Right-angle marks (elbow or dot=True) are rebuilt on the inner side when |angle| > 180°; note that
  `other_angle=True` gives a NEGATIVE value in Manim, so always compare abs().
- LayoutCheck also reports a line/arc running through a label (Liang–Barsky on the stroke's control
  polygon vs. the label box shrunk 18 %, axes/grids skipped), angle marks on the reflex side, and runs
  once more after construct(). If the model replies while the last preview still has problems, the
  agent sends it back to fix them (config.MAX_LAYOUT_NUDGES = 2 per request).
- Fill the frame (Krisz's wish: content top to bottom, not a thin strip): system prompt rule + 
  LayoutCheck.check_fill at the end of every scene (close_section). Content under the title band must
  span ≥ 60 % (LayoutCheck.FILL) of the usable height and width (margins 0.4/0.5, safe lanes excluded);
  title cards / ≤ 2 lone texts are skipped. Reported like other layout problems, so it triggers a fix.
- Tools are `strict: true` (all objects `additionalProperties: false`; no minItems/min/max – strict
  rejects them, so `_parse_edits` validates in code and also accepts a JSON-encoded string). Cause:
  a turn where the model sent `edits` as one garbled string 4×, burned the retry budget and ended with
  an empty reply – nothing shown. A reply with no text and no tool call now gets one "[App] reply now"
  retry, then a Hungarian error; `refusal` stop reasons are shown too. Never end a turn silently.
- Project files (`.manimai`, engine/package.py): zip with `manimai.json` (format 1) + meta, scene,
  history, versions/, renders/, audio/, overlay/ (no media/ cache, no exports/). Import unpacks only
  whitelisted paths into a new project (cost reset, unpinned). Buttons: share icon in the stage head
  (save), upload icon next to "Új animáció" (open).
- Fullscreen preview (⛶ button, F, double-click video; Esc exits): body.preview-fs makes the preview
  area fixed over the window and the Tauri window goes fullscreen (capability
  core:window:allow-set-fullscreen). The stepper's "4. Export" is the only export entry in the header.
- Fewer paid render rounds: render_child.LayoutCheck reports overlapping text/formulas and objects
  outside the frame after every play(); the tool result lists them and asks for ONE combined fix, or
  tells the model to reply when nothing is wrong. Review frames are taken at the end of every scene.
  Calls use `output_config.effort` = config.EFFORT ("high", env MANIM_AGENT_EFFORT); MAX_TOKENS 32000.
- Manual editor names objects in plain Hungarian (tweaks.describe: class/method → "Kör", text content,
  variable name) and lists every colour literal in the code; the Colours tab can swap one colour
  everywhere at once. Palette, timeline and editor changes share one sticky "Előnézet frissítése" bar.
- Manual editor under the preview ("Kézi szerkesztés"): form fields, not code, and zero API tokens.
  Renders record a timeline (play/wait line + start time, `renders/vNNN.json`) so fields can seek the
  video. Playback speed is applied at render time (`--speed`), not in the code. A failed manual
  render restores the previous code, theme and speed.
- No render timeouts (`PREVIEW_TIMEOUT_S`/`FINAL_TIMEOUT_S` are None unless the
  `MANIM_AGENT_PREVIEW_TIMEOUT` env var is set; README's "timeouts" wording is outdated). A slow render is not an error; timeouts made the model rewrite working code and
  wasted credits. The Stop button is the only limit. The model must fix errors with small edit_scene
  changes, never full rewrites.
- Exact API cost shown after every call and per request/project (prices in config.PRICES, from the
  official pricing page: Sonnet 5.5 $2/$10, cache write $2.50, cache read $0.10; Opus 5.5 double,
  cache read $0.20).
- Detailed live progress: phase, formula being compiled, animation n/total + %, stall warnings.

- Shared account for peers: `proxy/` is a free Cloudflare Worker (README there) that holds the real
  Anthropic key as a secret. Peers paste an invite code (`mai_…`, made with `node proxy/admin.mjs add`)
  instead of an API key; it is stored in the same keychain entry. When the stored secret starts with
  `mai_`, agent.rs sets ANTHROPIC_BASE_URL to `PROXY_URL` (top of src/main.js, empty = disabled) and
  the SDK talks to the proxy. The proxy allows only streamed /v1/messages with the app's models,
  max_tokens ≤ 32000, exactly write_scene/edit_scene and an approved system-prompt hash; it enforces
  per-user daily/monthly USD limits (Hungarian days), a per-minute limit and revocation, and meters
  cost from the stream. Its errors carry `[manimai:code] <Hungarian message>`, shown as is by onError.
  Keep its PRICES / MAX_TOKENS / tool names in sync with config.py and agent.py.
- Self sign-up (v0.2.6): the first-run window asks for full name + group code („csoportkód”) and
  POSTs to the proxy's `/v1/register`, which creates the user and returns the `mai_` code; the app
  saves it in the keychain. "Van már meghívókódom…" switches to the old paste-a-code/key form.
  Proxy side: `settings` table (group code hash, default limits for sign-ups, sign-ups per network
  address / per day, total caps for all users), `signups` and `reg_attempts` tables (IP hashes only),
  optional NOTIFY_WEBHOOK secret (Discord/Slack) per sign-up. Duplicate names get " (2)". A revoked
  or unknown code shows „Újra regisztrálok”, which deletes the key and reopens the sign-up window.
  schema.sql is CREATE IF NOT EXISTS only, so `npm run db:init` is safe to re-run after updates.

## Hard-won lessons (do not regress)

- **anthropic SDK 2.x sends the API key as `Authorization: Bearer`, not `x-api-key`.** The proxy
  accepts both; anything else that checks keys must too.

- **Windows stdin freeze:** every subprocess the engine starts must get `stdin=subprocess.DEVNULL`.
  Inheriting the bridge's stdin pipe (which the bridge is blocked reading) freezes the child at Python
  startup until the next command. This caused all the early "render timed out" failures.
- **tlmgr on Windows:** `tlmgr.bat` can exit 0 when it failed. Always verify installed files with
  kpsewhich (setup_tex.missing_files). Call tlmgr by absolute path but do NOT resolve symlinks
  (on macOS/Linux it is a symlink and breaks when resolved). `tlmgr update --self` is often needed.
- **Env dir must be ASCII without spaces** (LaTeX breaks on `C:\Users\Krisztián`): LOCALAPPDATA\ManimAI,
  falling back to C:\ProgramData\ManimAI; ~/Library/ManimAI on macOS. LaTeX temp files go to
  `MANIM_AGENT_TEX_DIR` inside it.
- **Engine updates:** install with `--reinstall-package manim-agent` (otherwise uv may keep old files).
  The engine reports its version in the `ready` event; the UI warns on mismatch.
- **Cargo:** keep the committed Cargo.lock. Without it, cargo picked tauri-runtime 2.12 with tauri 2.11
  and the build failed inside the tauri crate.
- **Manim 0.22 internals:** `Scene.wait` calls `play(Wait())` internally (count once);
  `tex_to_svg_file` receives Manim's `\special{dvisvgm:raw…}` wrapper (strip it for display).
- TinyTeX releases are versioned assets (`TinyTeX-1-windows-v2026.11.exe` is a 7-Zip SFX, run with `-y`
  in the target dir; macOS/Linux are `.tar.xz`). The latest tag is read from the /releases/latest redirect.

## Release process

1. Bump the version in `package.json`, `src-tauri/Cargo.toml`, `src-tauri/tauri.conf.json`,
   the `manim-ai` entry in `src-tauri/Cargo.lock`, and `update.json` (old installs show it as a notice).
2. `npm run build` regenerates `engine/manim_agent/_version.py`.
3. Push, then run the workflow: `gh workflow run "Build installers"` (Actions tab → Run workflow).
   It publishes a prerelease tagged `v<version>`.
4. A changed version makes installed apps refresh the engine and re-check LaTeX on next start.
5. If `system_prompt.md` changed: `cd proxy && node admin.mjs allow-prompt` (otherwise invite-code
   users of the new version are refused). Keep the old hashes so older installs keep working.
- Krisz wants packages/zips named by version, e.g. `manim-ai-v0.1.8.zip`.
- Installers are unsigned (SmartScreen / Gatekeeper warnings, same as Doksi).

## Testing tips

- Engine alone: `cd engine && uv venv --python 3.12 && uv pip install -e .` then
  `uv run manim-agent` (CLI) or `python -m manim_agent.bridge` (JSON lines).
- Renderer without the API: `from manim_agent.renderer import render` on a scene file; progress via
  `on_progress`. Agent logic can be tested with a fake client exposing `messages.stream(...)`.
- Windows-specific behaviour (pipes, tlmgr.bat, paths) cannot be reproduced on Linux: test on the
  real machine with `npm run tauri dev`.
- Dev run on Rust 1.100: tauri-build copies `uv.exe` and the `engine/` resource into
  `src-tauri/target/debug/build/` instead of `target/debug/`, so the app's engine install fails with
  "nem található a uv" / "A motor másolása nem sikerült". Copy both up one level (installers are fine).
- The installed app and a dev build share one WebView2 profile (same identifier): close the installed
  app before `npm run tauri dev`. With `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS="--remote-debugging-port=9222
  --remote-allow-origins=*"` the dev window can be inspected/driven over CDP.
- To make the dev app reinstall the engine from the repo, change `app_version` in
  `%LOCALAPPDATA%\ManimAI\env.json` (UTF-8 without BOM).
