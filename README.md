# Manim AI

Desktop app (Windows + macOS) that turns a topic, instructions or a full script into a
[Manim](https://www.manim.community/) math animation. Claude writes the code, the app
renders a preview, Claude checks the frames and fixes problems, and you refine it in chat.
At the end it renders a final 1080p / 4K video.

## For users

Download the installer from the Releases page. On first launch the app installs its own
Python, Manim and LaTeX (about 600 MB, a few minutes, once) and asks for an
[Anthropic API key](https://console.anthropic.com/settings/keys), which is stored in the
system keychain.

- Projects: `Documents/Manim AI/Projektek/<name>/` (every preview version in `Változatok/` + `Előnézetek/`, final videos in `Exportált videók/`)
- Environment: `%LOCALAPPDATA%\ManimAI` (or `C:\ProgramData\ManimAI` if the user name has accents
  or spaces), `~/Library/ManimAI` on macOS. Settings → *Környezet törlése* removes it; the Windows
  uninstaller removes it too when "delete app data" is ticked.

## Costs, aspect ratio, style

- Every API call's exact cost is computed from the token usage the API reports and the prices in
  `engine/manim_agent/config.py` (`PRICES`, from platform.claude.com/docs/en/about-claude/pricing).
  Update that table if prices change. Each project's running total is in its `meta.json`.
- The aspect ratio (16:9, 9:16, 1:1, 4:3) is chosen per project on the start screen and fixed for
  that project. The short side is always 8 Manim units.
- Hungarian notation is built in: decimal comma (enforced for automatic numbers), right angles as
  arc + dot (RightAngle is converted automatically), `\vec{a}` prints underlined, `\overrightarrow{AB}`.
- 9:16 projects keep TikTok/Reels safe lanes (`SAFE_LANES` in config.py: top 2.5 %, bottom 16 %): the model is told the safe
  area and every preview is checked for content in the lanes; the player shows them as an overlay.
- Mode per project: full explanation or animation only (switch next to the chat input).
- Style (text font, colours, notation rules) is global, set in Settings, stored in
  `Documents/Manim AI/style.json`. The bundled TeX Gyre Bonum font is registered at render time.

## Development

Requirements: Node 22, Rust (stable), and for the engine tests Python 3.12 + LaTeX.

```
npm install
npm run tauri dev
```

The first `dev`/`build` downloads the `uv` binary into `src-tauri/binaries/`
(`scripts/fetch-uv.mjs`). The first app start then runs the normal setup wizard.

Release: bump the version in `package.json`, `src-tauri/Cargo.toml` and
`src-tauri/tauri.conf.json`, push, then *Actions → Build installers → Run workflow*. To show the
"new version" notice in older copies, update `update.json`.

A changed app version makes existing installs refresh the engine on next start (about a minute;
Python and LaTeX are kept).

## How it fits together

```
window (src/main.js)
   │ invoke / events
Rust (src-tauri/src)
   ├─ setup.rs   first-run install: uv → Python 3.12 → engine + Manim → TinyTeX → test render
   ├─ agent.rs   starts `python -m manim_agent.bridge`, relays JSON lines both ways
   ├─ keys.rs    API key in the OS keychain
   └─ paths.rs   where things live (ASCII-safe env dir, projects in Documents)
Python engine (engine/manim_agent)
   ├─ bridge.py      JSON-lines protocol (documented in the file)
   ├─ agent.py       Claude tool loop: write/edit scene → render → errors or frames back
   ├─ prompts/system_prompt.md   Manim CE cheat sheet: the main lever for output quality
   ├─ sandbox.py     static check of generated code (allowed imports only, no file/process access)
   ├─ renderer.py    isolated render process, no API key in its environment, timeouts
   ├─ setup_tex.py   TinyTeX + the LaTeX packages Manim needs
   └─ cli.py         terminal version for testing prompts without the app
```

Testing the engine alone (with Manim + LaTeX installed):

```
cd engine
uv venv --python 3.12 && uv pip install -e .
ANTHROPIC_API_KEY=... uv run manim-agent
```

## Known limitations

- The installers are not code-signed, so Windows SmartScreen and macOS Gatekeeper show a warning
  on first launch (same as Matekos Doksi).
- `sandbox.py` is a guard rail, not a real sandbox: generated code runs as the user.
- The first LaTeX setup needs to reach CTAN (`tlnet.yihui.org`, with `mirror.ctan.org` as fallback).
