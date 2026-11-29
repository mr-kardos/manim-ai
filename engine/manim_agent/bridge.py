"""JSON-lines bridge for the desktop app.

The Tauri app spawns `python -m manim_agent.bridge` and talks over stdin/stdout:
one JSON object per line in each direction. Long jobs (a chat turn, a final
render) run on a worker thread, so "cancel" is handled while they run.

Commands (stdin):
  {"cmd": "list"}
  {"cmd": "new",    "title": "...", "aspect": "9:16", "mode": "explain",
   "options": {"length": ..., "pace": ..., "theme": ...},
   "colors": {"background", "text_color", "palette": [...]}}   colours edited on the start screen
                                                   create + open a project (16:9, 9:16, 1:1, 4:3);
                                                   options from the start screen (config.OPTION_HINTS)
  {"cmd": "set_mode", "mode": "clean"}             explain = full explanation, clean = animation only
  {"cmd": "get_style"} / {"cmd": "set_style", "style": {...}}   fonts, colours, notation (config.DEFAULT_STYLE)
  {"cmd": "open",   "project": "id-or-path"}
  {"cmd": "rename", "title": "..."}
  {"cmd": "send",   "text": "..."}
  {"cmd": "export", "quality": "h"}                 l | m | h | p | k
  {"cmd": "revert", "version": 3}
  {"cmd": "code",   "version": 3}                   code of a version (omit for current)
  {"cmd": "code_changed"}                           user edited scene.py by hand
  {"cmd": "set_model", "model": "claude-opus-5-5"}
  {"cmd": "tweaks"}                                 editable values of the current scene (manual editor)
  {"cmd": "apply_tweaks", "hash": "...", "changes": [{"id": ..., "value": ...}],
   "theme": "board", "speed": 1.5, "colors": {...},
   "plan": {"speeds": {"0": 1.5}, "pauses": {"2": 1}}} apply the user's own edits and re-render; no API call
  {"cmd": "add_audio", "path": "...", "scene": 0, "offset": 0}   narration clip onto the timeline
  {"cmd": "add_overlay", "path": "...", "scene": 0, "offset": 0}  video onto the overlay track (+ its sound)
  {"cmd": "set_clips", "clips": [...], "overlays": [...]}   move / cut / crop / remove items (no render)
  {"cmd": "pin", "project": "path", "pinned": true}   keep a project at the top of the list
  {"cmd": "delete_project", "project": "path"}     delete the project folder for good (the UI asks first)
  {"cmd": "export_project", "project": "path", "dest": "x.manimai"}   shareable project file (package.py)
  {"cmd": "import_project", "path": "x.manimai"}    unpack it as a new project and open it
  {"cmd": "cancel"}

Events (stdout): everything Agent.emit produces (text_delta, tool_start,
render_start, render_log, render_failed, render_done, export_done, reverted,
cancelled, error, turn_done, manual_done, manual_failed, tweaks), plus:
  {"type": "ready"}, {"type": "busy", "busy": bool},
  {"type": "projects", "items": [...]}, {"type": "opened", ...}, {"type": "code", ...}

The API key comes from ANTHROPIC_API_KEY, set by the app from the OS keychain. With an invite code
(`mai_…`) the app also sets ANTHROPIC_BASE_URL to the shared-key proxy (proxy/); the SDK reads both.
"""
from __future__ import annotations

import json
import sys
import threading

from . import config as cfg
from .agent import Agent
from .project import Project

_out_lock = threading.Lock()


def emit(ev: dict) -> None:
    line = json.dumps(ev, ensure_ascii=False)
    with _out_lock:
        sys.stdout.write(line + "\n")
        sys.stdout.flush()


class Bridge:
    def __init__(self) -> None:
        self.agent: Agent | None = None
        self.model = cfg.MODEL
        self.worker: threading.Thread | None = None

    @property
    def busy(self) -> bool:
        return self.worker is not None and self.worker.is_alive()

    def run_in_background(self, fn, *args) -> None:
        def job():
            try:
                fn(*args)
            except Exception as e:  # noqa: BLE001
                emit({"type": "error", "message": f"{type(e).__name__}: {e}"})
            finally:
                emit({"type": "busy", "busy": False})
        emit({"type": "busy", "busy": True})
        self.worker = threading.Thread(target=job, daemon=True)
        self.worker.start()

    def _apply_tweaks(self, msg: dict) -> None:
        from .tweaks import TweakError
        try:
            self.agent.apply_manual(msg.get("hash"), msg.get("changes") or [],
                                    theme=msg.get("theme"), speed=msg.get("speed"),
                                    colors=msg.get("colors"), plan=msg.get("plan"))
        except TweakError as e:
            emit({"type": "manual_failed", "error": str(e)})
            emit(self.agent.tweaks())

    def opened(self, project: Project) -> None:
        self.agent = Agent(project, emit, model=self.model)
        emit({"type": "opened", **project.summary(), "history": self.agent.messages})

    def handle(self, msg: dict) -> None:
        cmd = msg.get("cmd")
        if cmd == "cancel":
            if self.agent:
                self.agent.cancel()
            return
        if cmd == "list":
            emit({"type": "projects", "items": Project.list_summaries()})
            return
        if cmd == "get_style":
            emit({"type": "style", "style": cfg.load_style(), "aspects": {k: v[2] for k, v in cfg.ASPECTS.items()}})
            return
        if cmd == "set_style":
            emit({"type": "style", "style": cfg.save_style(msg.get("style") or {}),
                  "aspects": {k: v[2] for k, v in cfg.ASPECTS.items()}})
            return
        if cmd == "pin":
            Project.open(msg["project"]).pinned = bool(msg.get("pinned"))
            emit({"type": "projects", "items": Project.list_summaries()})
            return
        if cmd == "delete_project":
            from pathlib import Path
            target = Path(msg["project"])
            if target.resolve().parent != cfg.PROJECTS_DIR.resolve() or not target.is_dir():
                emit({"type": "error", "message": "Csak a projektek mappájában lévő projekt törölhető."})
                return
            is_open = self.agent is not None and self.agent.project.root.resolve() == target.resolve()
            if is_open and self.busy:
                emit({"type": "error", "message": "Ez a projekt most dolgozik. Állítsd le, aztán töröld."})
                return
            if is_open:
                self.agent = None
            try:
                Project.open(msg["project"]).delete()
            except OSError as e:
                emit({"type": "error", "message": f"A projektet nem sikerült teljesen törölni ({e}). "
                                                  "Zárd be a fájljait (pl. lejátszót), és próbáld újra."})
                emit({"type": "projects", "items": Project.list_summaries()})
                return
            emit({"type": "project_deleted", "project": str(target), "was_open": is_open})
            emit({"type": "projects", "items": Project.list_summaries()})
            return
        if cmd == "set_mode":
            if self.agent:
                self.agent.set_mode(msg.get("mode", "explain"))
                emit({"type": "mode", "mode": self.agent.project.mode})
            return
        if cmd == "set_model":
            self.model = msg["model"]
            if self.agent:
                self.agent.model = self.model
            emit({"type": "model", "model": self.model})
            return
        if self.busy and cmd in ("send", "export", "revert", "new", "open", "code_changed", "apply_tweaks",
                                 "save_code", "duplicate_project", "import_project", "export_project", "add_audio", "add_audio_data", "add_overlay", "set_clips"):
            emit({"type": "error", "message": "Még dolgozom az előző kérésen. Várd meg, vagy nyomd meg a Leállítás gombot."})
            return
        if cmd == "new":
            project = Project.create(msg.get("title") or "Névtelen animáció")
            project.aspect = msg.get("aspect") or "16:9"
            project.mode = msg.get("mode") or "explain"
            project.options = msg.get("options") or {}
            project.colors = msg.get("colors")
            self.opened(project)
            emit({"type": "projects", "items": Project.list_summaries()})
        elif cmd == "duplicate_project":
            from pathlib import Path
            target = Path(msg["project"])
            if target.resolve().parent != cfg.PROJECTS_DIR.resolve() or not target.is_dir():
                emit({"type": "error", "message": "Csak a projektek mappájában lévő projekt másolható."})
                return
            dup = Project.open(msg["project"]).duplicate(msg.get("title"))
            self.opened(dup)
            emit({"type": "projects", "items": Project.list_summaries()})
            emit({"type": "project_duplicated", "title": dup.title})
        elif cmd == "open":
            self.opened(Project.open(msg["project"]))
        elif cmd == "export_project":
            from .package import export_project
            def job(project=Project.open(msg["project"]), target=msg["dest"]):
                dest = export_project(project, target)
                emit({"type": "project_exported", "path": str(dest), "size": dest.stat().st_size})
            self.run_in_background(job)
        elif cmd == "import_project":
            from .package import import_project
            try:
                project = import_project(msg["path"])
            except ValueError as e:
                emit({"type": "error", "message": str(e)})
                return
            self.opened(project)
            emit({"type": "projects", "items": Project.list_summaries()})
            emit({"type": "project_imported", "title": project.title})
        elif self.agent is None:
            emit({"type": "error", "message": "Nincs megnyitott projekt."})
        elif cmd == "rename":
            self.agent.project.title = msg["title"]
            emit({"type": "projects", "items": Project.list_summaries()})
        elif cmd == "send":
            self.run_in_background(self.agent.send, msg["text"])
        elif cmd == "export":
            self.run_in_background(self.agent.export, msg.get("quality", "h"))
        elif cmd == "revert":
            self.agent.revert(int(msg["version"]))
        elif cmd == "code":
            v = msg.get("version")
            p = self.agent.project
            path = p.dir("versions") / f"v{int(v):03d}.py" if v else p.scene_file
            emit({"type": "code", "version": v, "code": path.read_text(encoding="utf-8") if path.exists() else ""})
        elif cmd == "save_code":
            self.run_in_background(self.agent.apply_code, msg.get("code") or "")
        elif cmd == "code_changed":
            self.agent.note_code_changed_by_user()
        elif cmd == "tweaks":
            emit(self.agent.tweaks())
        elif cmd == "apply_tweaks":
            self.run_in_background(self._apply_tweaks, msg)
        elif cmd == "add_audio":
            from .audio import AudioError
            try:
                clip = self.agent.add_audio(msg["path"], int(msg.get("scene") or 0), float(msg.get("offset") or 0))
                emit({"type": "audio_added", "clip": clip})
            except AudioError as e:
                emit({"type": "audio_failed", "error": str(e)})
            emit(self.agent.tweaks())
        elif cmd == "add_audio_data":
            import base64
            from .audio import AudioError
            try:
                raw = base64.b64decode(msg.get("b64") or "")
                clip = self.agent.add_audio_bytes(
                    raw, msg.get("name") or "Narráció.wav",
                    int(msg.get("scene") or 0), float(msg.get("offset") or 0),
                )
                emit({"type": "audio_added", "clip": clip})
            except (AudioError, ValueError) as e:
                emit({"type": "audio_failed", "error": str(e)})
            emit(self.agent.tweaks())
        elif cmd == "add_overlay":
            from .audio import AudioError
            try:
                ov = self.agent.add_overlay(msg["path"], int(msg.get("scene") or 0), float(msg.get("offset") or 0))
                emit({"type": "overlay_added", "overlay": ov})
            except AudioError as e:
                emit({"type": "audio_failed", "error": str(e)})
            emit(self.agent.tweaks())
        elif cmd == "set_clips":
            self.agent.set_clips(msg.get("clips") or [], msg.get("overlays"))
            emit(self.agent.tweaks())
        else:
            emit({"type": "error", "message": f"Unknown command: {cmd}"})


def main() -> None:
    # line-buffered UTF-8 regardless of the OS console encoding
    sys.stdout.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
    sys.stdin.reconfigure(encoding="utf-8")  # type: ignore[attr-defined]
    bridge = Bridge()
    try:
        from ._version import APP_VERSION as engine_version
    except ImportError:
        engine_version = "unknown"
    emit({"type": "ready", "model": bridge.model, "engine_version": engine_version})
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            bridge.handle(json.loads(line))
        except Exception as e:  # never crash the bridge
            emit({"type": "error", "message": f"{type(e).__name__}: {e}"})
    if bridge.agent:
        bridge.agent.cancel()


if __name__ == "__main__":
    main()
