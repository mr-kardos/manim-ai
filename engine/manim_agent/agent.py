"""The agent: talks to Claude, applies code changes, renders, and feeds results back.

UI-agnostic: everything the user should see is reported through `emit(event)`
with plain dicts, so the CLI and the Tauri bridge both just forward events.
"""
from __future__ import annotations

import copy
import json
import shutil
from pathlib import Path
import threading
import time
from importlib import resources
from typing import Any, Callable

from . import audio
from . import config as cfg
from . import tweaks
from .project import Project, strip_images
from .renderer import render, review_times, sample_frames
from .sandbox import check_code

Emit = Callable[[dict[str, Any]], None]

SYSTEM_PROMPT = resources.files("manim_agent").joinpath("prompts/system_prompt.md").read_text(encoding="utf-8")

TOOLS = [
    {
        "name": "write_scene",
        "description": (
            "Replace the whole scene file with new code, then render a low-quality preview. "
            "Returns the render error, or still frames from the finished video for you to inspect. "
            "Use only for the first version, or when the user asks to start over. "
            "To fix errors or make changes, use edit_scene: rewriting the whole file is slow and costly."
        ),
        "strict": True,   # the API guarantees the input matches the schema
        "input_schema": {
            "type": "object",
            "properties": {"code": {"type": "string", "description": "Complete Python source defining MainScene."}},
            "required": ["code"],
            "additionalProperties": False,
        },
    },
    {
        "name": "edit_scene",
        "description": (
            "Apply exact find-and-replace edits to the current scene file, then render a preview. "
            "Each old_str must appear exactly once in the current code. Edits apply in order. "
            "Prefer this over write_scene for changes, so unchanged parts stay identical."
        ),
        # strict: the edits always arrive as a real array of {old_str, new_str} objects. Without it
        # the model once sent the whole array as one garbled string, four times in a row.
        "strict": True,
        "input_schema": {
            "type": "object",
            "properties": {
                "edits": {
                    "type": "array",
                    "items": {
                        "type": "object",
                        "properties": {"old_str": {"type": "string"}, "new_str": {"type": "string"}},
                        "required": ["old_str", "new_str"],
                        "additionalProperties": False,
                    },
                }
            },
            "required": ["edits"],
            "additionalProperties": False,
        },
    },
]


class ToolError(Exception):
    """A tool call that failed before rendering (bad edit, unsafe code)."""


class Cancelled(Exception):
    """The user pressed Stop."""


class Agent:
    def __init__(self, project: Project, emit: Emit, client=None, model: str = cfg.MODEL):
        if client is None:
            import anthropic
            client = anthropic.Anthropic()
        self.client = client
        self.model = model
        self.project = project
        self.emit = emit
        self.messages: list[dict] = project.load_history()
        self._notes: list[str] = []
        self._cancel = threading.Event()
        self._proc = None

    # ------------------------------------------------------------------ public
    def send(self, user_text: str) -> None:
        """Handle one user message: run the model/tool loop until the model replies in text."""
        text = user_text
        if self._notes:
            text = "\n\n".join(f"[App note: {n}]" for n in self._notes) + "\n\n" + user_text
            self._notes.clear()
        self.messages.append({"role": "user", "content": [{"type": "text", "text": text}]})

        failures = 0
        nudges = 0
        empty_retry = False
        self._open_problems = []
        self.turn_cost = 0.0
        self._cancel.clear()
        try:
            for step in range(cfg.MAX_STEPS_PER_TURN):
                self._check_cancel()
                force_text = failures >= cfg.MAX_CONSECUTIVE_FAILURES or step == cfg.MAX_STEPS_PER_TURN - 1
                msg = self._call_model(force_text)
                serialized = _serialize(msg.content)
                content = serialized or [{"type": "text", "text": "(no reply)"}]
                self.messages.append({"role": "assistant", "content": content})

                if msg.stop_reason == "refusal":
                    self.emit({"type": "error", "message": "A modell ezt a kérést elutasította. "
                               "Fogalmazd át, vagy próbáld a másik modellel (Beállítások)."})
                    break

                tool_uses = [b for b in content if b["type"] == "tool_use"]
                if not serialized:
                    # nothing for the user (no text, no tool call): never end the turn silently
                    if not empty_retry and step < cfg.MAX_STEPS_PER_TURN - 1:
                        empty_retry = True
                        self.messages.append({"role": "user", "content": [{"type": "text", "text": (
                            "[App] Your last reply was empty: the user saw nothing. Reply to the user now, "
                            "in Hungarian. If your edits kept failing, say briefly what went wrong and what "
                            "you would change, so they can ask you to continue.")}]})
                        continue
                    self.emit({"type": "error", "message": (
                        "A modell nem adott választ, ezért nem készült új változat. Az előző előnézet "
                        "megmaradt; írd meg újra a kérést (pl. „javítsd a hibákat”), és folytatja.")})
                    break
                if not tool_uses:
                    # the model answered although the latest preview still has layout problems
                    # (overlapping labels, a line through a label, an angle mark on the outside):
                    # send it back once or twice to fix and re-render them
                    if (self._open_problems and nudges < cfg.MAX_LAYOUT_NUDGES and not force_text
                            and step < cfg.MAX_STEPS_PER_TURN - 2):
                        nudges += 1
                        self.emit({"type": "text_delta",
                                   "text": "\n\n*Automatikus ellenőrzés: elrendezési hibák javítása…*\n\n"})
                        self.messages.append({"role": "user", "content": [{"type": "text", "text": (
                            "[App: automatic check] The latest preview still has these layout problems:\n- "
                            + "\n- ".join(self._open_problems) +
                            "\n\nFix them now with ONE edit_scene call so the preview is re-rendered. Only if "
                            "one is clearly intentional (e.g. a label on its own formula), reply in one "
                            "sentence why it stays.")}]})
                        continue
                    break

                results = []
                for tu in tool_uses:
                    if msg.stop_reason == "max_tokens" and tu is tool_uses[-1]:
                        results.append(_error_result(tu["id"], "Your output was cut off by the token limit. "
                                       "Use edit_scene with smaller edits, or write a shorter scene."))
                        failures += 1
                        continue
                    ok, result = self._run_tool(tu, failures)
                    failures = 0 if ok else failures + 1
                    results.append(result)
                self.messages.append({"role": "user", "content": results})
        except Cancelled:
            self._repair_history()
            self._notes.append("The user pressed Stop and interrupted your previous turn.")
            self.emit({"type": "cancelled"})
        except Exception as e:  # network/API errors: keep the conversation consistent
            self._repair_history()
            self.emit({"type": "error", "message": f"{type(e).__name__}: {e}"})
        finally:
            self.project.save_history(self.messages)
            self.emit({"type": "turn_done", "turn_cost": round(self.turn_cost, 4),
                       "project_cost": round(self.project.cost, 4)})

    def cancel(self) -> None:
        """Stop the current turn: interrupts the model stream and kills a running render."""
        self._cancel.set()
        proc = self._proc
        if proc is not None and proc.poll() is None:
            proc.kill()

    def _account(self, msg) -> None:
        """Exact cost of one API call, from the usage the API reports."""
        u = msg.usage
        cost = cfg.cost_usd(self.model, u)
        if cost is not None:
            self.turn_cost += cost
            total = self.project.add_cost(cost)
        else:
            total = self.project.cost
        self.emit({"type": "usage", "model": self.model, "cost": None if cost is None else round(cost, 5),
                   "turn_cost": round(self.turn_cost, 4), "project_cost": round(total, 4),
                   "input": u.input_tokens, "output": u.output_tokens,
                   "cache_write": getattr(u, "cache_creation_input_tokens", 0) or 0,
                   "cache_read": getattr(u, "cache_read_input_tokens", 0) or 0})

    def _project_block(self) -> str:
        """Per-project instructions: canvas size and the user's style. Kept outside the cached prompt."""
        c = cfg.canvas(self.project.aspect, 1080)
        fw, fh = c["frame_width"], c["frame_height"]
        label = cfg.ASPECTS.get(self.project.aspect, cfg.ASPECTS["16:9"])[2]
        canvas_line = f"Canvas: {label}. The frame is {fw:.1f} units wide and {fh:.1f} units tall, centred at ORIGIN"
        if not cfg.SAFE_LANES.get(self.project.aspect):
            canvas_line += (f": keep everything within x ∈ [{-fw/2 + 0.5:.1f}, {fw/2 - 0.5:.1f}], "
                            f"y ∈ [{-fh/2 + 0.4:.1f}, {fh/2 - 0.4:.1f}]")
        lines = ["# This project", "", canvas_line + "."]
        if fh > fw:
            lines.append("This is a vertical video: stack content top to bottom, keep text short per line, "
                         "and size titles to the narrow width (check `width` and scale down if needed).")
        lanes = cfg.SAFE_LANES.get(self.project.aspect)
        if lanes:
            top, bottom = fh / 2 - lanes.get("top", 0) * fh - 0.3, -fh / 2 + lanes.get("bottom", 0) * fh + 0.3
            left, right = -fw / 2 + 0.4, fw / 2 - lanes.get("right", 0) * fw - 0.4
            covered = [f"the {k} {lanes[k]:.1%}".replace(".0%", "%") for k in ("top", "bottom", "right") if lanes.get(k)]
            lines.append(
                f"SAFE AREA (mandatory): TikTok/Reels/Shorts cover {' and '.join(covered)} of the frame with their "
                f"own buttons and captions. Keep EVERY object, including titles and labels, within x ∈ [{left:.1f}, "
                f"{right:.1f}], y ∈ [{bottom:.1f}, {top:.1f}]. Centre the composition around ({(left + right) / 2:.1f}; "
                f"{(top + bottom) / 2:.1f}), not ORIGIN. The app checks every preview for content in these lanes.")
        lines += ["", "Mode: " + cfg.MODES.get(self.project.mode, cfg.MODES["explain"])]
        opts = self.project.options
        for key, hints in cfg.OPTION_HINTS.items():
            if opts.get(key) in hints:
                lines.append(hints[opts[key]])
        st = self.style()
        pal = st.get("palette") or []
        lines += ["", "Style chosen by the user (background, default text colour and text font are applied "
                  "automatically; do not override them unless the user asks):",
                  f"- Background {st.get('background')}, text colour {st.get('text_color')}"
                  + (f", text font {st['text_font']}" if st.get("text_font") else "") + "."]
        if st.get("math_font") == "bonum":
            lines.append("- Formulas compile with XeLaTeX in TeX Gyre Bonum Math (applied automatically): "
                         "accented letters work inside \\text{...}; do not load packages or change the TeX template.")
        if pal:
            names = ["main objects", "secondary objects", "highlights", "extra", "extra"]
            lines.append("- Colour roles, used consistently: " + ", ".join(
                f'{names[i] if i < len(names) else "extra"}: ManimColor("{c}")' for i, c in enumerate(pal)) + ".")
        if st.get("notation", "").strip():
            lines.append("- Notation rules (always follow): " + st["notation"].strip())
        return "\n".join(lines)

    def style(self) -> dict:
        """The style used for this project: Settings plus the project's colour theme and own colours."""
        return cfg.project_style(self.project.theme, self.project.colors)

    def _render(self, quality: str = cfg.PREVIEW_QUALITY, **kwargs):
        """Render the current scene file with the project's canvas, style, speed and scene plan."""
        return render(self.project.scene_file, self.project.media_dir, quality=quality,
                      aspect=self.project.aspect, style=self.style(), speed=self.project.speed,
                      plan=self.project.plan,
                      on_log=lambda l: self.emit({"type": "render_log", "line": l}),
                      on_progress=lambda p: self.emit({"type": "render_progress", **p}), **kwargs)

    def tweaks(self) -> dict:
        """Editable values of the current scene for the manual editor (no model involved)."""
        version = self.project.current_version()
        timeline = self.project.version_timeline(version) if version else []
        data = tweaks.extract(self.project.read_code(), timeline)
        st = self.style()
        return {"type": "tweaks", "version": version, "theme": self.project.theme,
                "speed": self.project.speed, "colors": self.project.colors,
                "style_colors": {"background": st.get("background"), "text_color": st.get("text_color"),
                                 "palette": list(st.get("palette") or [])},
                "plan": self.project.plan, "sections": self.project.version_sections(version) if version else [],
                "clips": self.clip_info(), **data}

    def clip_info(self) -> dict:
        """Waveform and length of every audio clip and size/length of every overlay video, by id."""
        out = {}
        for c in self.project.plan["clips"]:
            path = self.project.clip_path(c)
            try:
                out[c["id"]] = {**audio.probe(path), "url": str(path)}
            except (audio.AudioError, OSError):
                out[c["id"]] = {"missing": True}
        for o in self.project.plan["overlays"]:
            path = self.project.overlay_dir / o["file"]
            try:
                out[o["id"]] = {**audio.probe_video(path), "url": str(path)}
            except (audio.AudioError, OSError):
                out[o["id"]] = {"missing": True}
        return out

    def add_audio(self, path: str, scene: int = 0, offset: float = 0.0) -> dict:
        """Copies a narration file into the project and puts it on the timeline."""
        info = audio.import_file(self.project.audio_dir, path)
        clip = {"id": info["file"], "file": info["file"], "name": info["name"], "scene": scene,
                "offset": offset, "duration": info["duration"], "gain": 1}
        plan = self.project.plan
        plan["clips"].append(clip)
        self.project.plan = plan
        return clip

    def add_audio_bytes(self, raw: bytes, name: str = "Narráció.wav", scene: int = 0, offset: float = 0.0) -> dict:
        """Saves in-app recorded microphone narration into the project and places it on the timeline."""
        info = audio.import_bytes(self.project.audio_dir, raw, name)
        clip = {"id": info["file"], "file": info["file"], "name": info["name"], "scene": scene,
                "offset": offset, "duration": info["duration"], "gain": 1}
        plan = self.project.plan
        plan["clips"].append(clip)
        self.project.plan = plan
        return clip

    def add_overlay(self, path: str, scene: int = 0, offset: float = 0.0) -> dict:
        """Copies a video onto the overlay track; its sound goes onto the audio track, linked to it."""
        info = audio.import_video(self.project.overlay_dir, path)
        ov = {"id": "v-" + info["file"], "file": info["file"], "name": info["name"], "scene": scene,
              "offset": offset, "duration": info["duration"]}
        plan = self.project.plan
        if info.get("has_audio"):
            try:
                audio.probe(self.project.overlay_dir / info["file"])   # waveform cache, fails if unreadable
                clip = {"id": "a-" + info["file"], "file": info["file"], "src": "overlay", "name": info["name"],
                        "scene": scene, "offset": offset, "duration": info["duration"], "gain": 1, "link": ov["id"]}
                ov["link"] = clip["id"]
                plan["clips"].append(clip)
            except audio.AudioError:
                pass
        plan["overlays"].append(ov)
        self.project.plan = plan
        return ov

    def set_clips(self, clips: list[dict], overlays: list[dict] | None = None) -> None:
        """Moves, cuts, crops, changes or removes audio clips and overlay videos. No re-render: the
        preview plays them live. A removed item's file stays in the project, so undo can bring it back.
        A cut piece is a new item with the same file (and a new id), so it is accepted when its file exists."""
        plan = self.project.plan

        def merge(items, known, keys, folder):
            out = []
            for c in items:
                if not isinstance(c, dict):
                    continue
                base = known.get(c.get("id"))
                if base is None and isinstance(c.get("file"), str) and \
                        (folder(c) / Path(c["file"]).name).is_file():
                    base = c   # a cut piece, or an item removed earlier and restored by undo
                if base is not None:
                    out.append({**base, **{k: c[k] for k in keys if k in c}})
            return out

        place = ("id", "scene", "offset", "trim_start", "length", "link")
        plan["clips"] = merge(clips, {c["id"]: c for c in plan["clips"]}, place + ("gain",),
                              lambda c: self.project.overlay_dir if c.get("src") == "overlay" else self.project.audio_dir)
        if overlays is not None:
            plan["overlays"] = merge(overlays, {o["id"]: o for o in plan["overlays"]},
                                     place + ("x", "y", "w", "key", "key_color", "key_tol"),
                                     lambda o: self.project.overlay_dir)
        self.project.plan = plan

    def _remap_colors(self, code: str, old: dict, new: dict, changes: list[dict]) -> list[dict]:
        """When the palette or text colour changes, literal uses of the old colours in the code
        (the model writes palette colours as ManimColor("#...")) follow them, unless edited by hand."""
        mapping = {}
        for o, n in zip(old.get("palette") or [], new.get("palette") or []):
            if o and n and o.upper() != n.upper():
                mapping.setdefault(o.upper(), n.upper())
        if old.get("text_color") and new.get("text_color") and old["text_color"].upper() != new["text_color"].upper():
            mapping.setdefault(old["text_color"].upper(), new["text_color"].upper())
        if not mapping:
            return changes
        taken = {c.get("id") for c in changes}
        extra = [{"id": it["id"], "value": mapping[str(it["value"]).upper()]}
                 for it in tweaks.extract(code).get("items", [])
                 if it["kind"] == "color" and it["id"] not in taken and str(it["value"]).upper() in mapping]
        return list(changes) + extra

    def apply_manual(self, code_hash: str | None, changes: list[dict], theme: str | None = None,
                     speed: float | None = None, colors: dict | None = None, plan: dict | None = None) -> None:
        """The user's own edits from the editor: patch the literals, re-render, save a version.
        Uses no API tokens; the model only gets a short note with the next message.
        colors: the project's own colours ({} = back to the theme); plan: scene speeds and pauses."""
        self._cancel.clear()
        old_code = self.project.read_code()
        if changes and code_hash and code_hash != tweaks.code_hash(old_code):
            raise tweaks.TweakError("A kód közben megváltozott. Nyisd meg újra a szerkesztőt.")
        old_theme, old_speed, old_colors, old_plan = (self.project.theme, self.project.speed,
                                                      self.project.colors, self.project.plan)
        old_style = self.style()
        if theme is not None and theme != old_theme:
            self.project.theme = theme
        if colors is not None:
            self.project.colors = colors or None
        if speed is not None and abs(float(speed) - old_speed) > 1e-6:
            self.project.speed = float(speed)
        if plan is not None:
            self.project.plan = {**old_plan, "speeds": plan.get("speeds") or {}, "pauses": plan.get("pauses") or {}}
        changes = self._remap_colors(old_code, old_style, self.style(), changes or [])

        notes: list[str] = []
        code = old_code
        try:
            if changes:
                code, notes = tweaks.apply(old_code, changes)
                check = check_code(code)
                if not check.ok:
                    raise tweaks.TweakError("A módosított kód nem ment át a biztonsági ellenőrzésen:\n" + check.message())
        except tweaks.TweakError:
            self.project.theme, self.project.speed = old_theme, old_speed
            self.project.colors, self.project.plan = old_colors, old_plan
            raise
        settings_same = (self.project.theme, self.project.speed, self.project.colors, self.project.plan) == \
            (old_theme, old_speed, old_colors, old_plan)
        if code == old_code and settings_same:
            self.emit({"type": "manual_done", "changed": False})
            return

        self.project.write_code(code)
        self.emit({"type": "render_start", "quality": cfg.PREVIEW_QUALITY, "manual": True})
        res = self._render(on_start=self._render_started)
        self._proc = None
        if self._cancel.is_set() or not res.ok:
            # put everything back: a manual edit must never leave a broken project behind
            self.project.write_code(old_code)
            self.project.theme, self.project.speed = old_theme, old_speed
            self.project.colors, self.project.plan = old_colors, old_plan
            if self._cancel.is_set():
                self.emit({"type": "cancelled"})
            else:
                short = (res.error or "").strip().splitlines()[-1:] or ["ismeretlen hiba"]
                self.emit({"type": "manual_failed", "error": short[0]})
            self.emit(self.tweaks())
            return

        version = self.project.save_version(res.video, res.timeline, res.sections)
        duration = sum(e["duration"] for e in res.timeline) or sample_frames(res.video, fractions=())[1]
        self.emit({"type": "render_done", "version": version, "seconds": round(res.seconds, 1),
                   "duration": round(duration, 1), "video": str(self.project.version_video(version)),
                   "manual": True})
        if notes:
            self._notes.append(f"The user edited values by hand in the app's editor (version {version}). "
                               "Keep these changes unless asked otherwise:\n- " + "\n- ".join(notes))
        if (self.project.theme, self.project.colors) != (old_theme, old_colors):
            self._notes.append("The user changed the project's colours; the new colours are in 'This project'. "
                               "Literal uses of the old palette colours in the code were updated to match.")
        if (self.project.plan["speeds"], self.project.plan["pauses"]) != (old_plan["speeds"], old_plan["pauses"]):
            self._notes.append("The user set per-scene speeds and pauses on the app's timeline. The app applies them "
                               "at render time, so do not imitate them in the code. Keep the self.next_section(...) "
                               "calls and their order, so the settings stay with the right scenes.")
        self.emit({"type": "manual_done", "changed": True, "version": version})
        self.emit(self.tweaks())

    def apply_code(self, code: str) -> None:
        """Validates, writes, and locally renders user-edited scene.py without calling Claude."""
        import ast
        self._cancel.clear()
        old_code = self.project.read_code()
        if code == old_code:
            self.emit({"type": "code_saved", "changed": False})
            return
        try:
            ast.parse(code)
        except SyntaxError as e:
            self.emit({"type": "code_failed", "error": f"Szintaktikai hiba a(z) {e.lineno}. sorban: {e.msg}",
                       "line": e.lineno})
            return
        check = check_code(code)
        if not check.ok:
            self.emit({"type": "code_failed", "error": "A kód nem ment át a biztonsági ellenőrzésen:\n" + check.message()})
            return

        self.project.write_code(code)
        self.emit({"type": "render_start", "quality": cfg.PREVIEW_QUALITY, "manual": True})
        res = self._render(on_start=self._render_started)
        self._proc = None
        if self._cancel.is_set() or not res.ok:
            self.project.write_code(old_code)
            if self._cancel.is_set():
                self.emit({"type": "cancelled"})
            else:
                report = res.error_report(15) if res.error else "ismeretlen hiba"
                self.emit({"type": "code_failed", "error": report})
            return

        version = self.project.save_version(res.video, res.timeline, res.sections)
        duration = sum(e["duration"] for e in res.timeline) or sample_frames(res.video, fractions=())[1]
        self.emit({"type": "render_done", "version": version, "seconds": round(res.seconds, 1),
                   "duration": round(duration, 1), "video": str(self.project.version_video(version)),
                   "manual": True})
        self.note_code_changed_by_user()
        self.emit({"type": "code_saved", "changed": True, "version": version, "code": code})
        self.emit(self.tweaks())

    def set_mode(self, mode: str) -> None:
        if mode == self.project.mode:
            return
        self.project.mode = mode
        what = "animation only (remove titles, captions and explanatory text)" if mode == "clean" \
            else "full explanation (add a title, step captions and a conclusion)"
        self._notes.append(f"The user switched this project to {what}. Apply it in your next change of the scene.")

    def _check_safe_lanes(self, frames) -> str | None:
        """Looks for visible content inside the safe lanes of a 9:16 video, in the sampled frames."""
        lanes = cfg.SAFE_LANES.get(self.project.aspect)
        if not lanes or not frames:
            return None
        import base64
        import io
        from PIL import Image
        bg = self.style().get("background") or "#000000"
        bg_rgb = tuple(int(bg.lstrip("#")[i:i + 2], 16) for i in (0, 2, 4))
        hits: dict[str, list[str]] = {}
        for f in frames:
            img = Image.open(io.BytesIO(base64.b64decode(f.png_b64))).convert("RGB")
            w, h = img.size
            boxes = {"top": (0, 0, w, int(h * lanes.get("top", 0))),
                     "bottom": (0, int(h * (1 - lanes.get("bottom", 0))), w, h),
                     "right": (int(w * (1 - lanes.get("right", 0))), 0, w, h)}
            boxes = {k: b for k, b in boxes.items() if lanes.get(k) and b[2] > b[0] and b[3] > b[1]}
            for name, box in boxes.items():
                region = img.crop(box)
                px = list(region.getdata())
                busy = sum(1 for p in px if sum(abs(p[i] - bg_rgb[i]) for i in range(3)) > 60)
                if px and busy / len(px) > 0.002:
                    t = f"{f.time_s:.1f} s"
                    if t not in hits.setdefault(name, []):
                        hits[name].append(t)
        if not hits:
            return None
        names = {"top": "top lane (app tabs)", "bottom": "bottom lane (caption, sound)", "right": "right lane (buttons)"}
        return "; ".join(f"content in the {names[k]} at {', '.join(v)}" for k, v in hits.items()) + \
            ". Move or shrink it into the safe area given in 'This project'."

    def _render_started(self, proc) -> None:
        self._proc = proc
        try:
            from ._version import APP_VERSION as v
        except ImportError:
            v = "?"
        self.emit({"type": "render_log", "line": f"[Manim AI] renderelő elindult (folyamat {proc.pid}, motor v{v})"})

    def _check_cancel(self) -> None:
        if self._cancel.is_set():
            raise Cancelled()

    def revert(self, version: int) -> None:
        self.project.restore_version(version)
        self._notes.append(f"The user reverted the scene to version {version}. The current code is now:\n"
                           f"```python\n{self.project.read_code()}\n```")
        self.emit({"type": "reverted", "version": version,
                   "video": str(self.project.version_video(version))})

    def note_code_changed_by_user(self) -> None:
        """Call when the user edited scene.py by hand (e.g. in the app's code editor)."""
        self._notes.append("The user edited the code by hand. The current code is now:\n"
                           f"```python\n{self.project.read_code()}\n```")

    def export(self, quality: str = "high_quality") -> None:
        """Final render of the current code; does not involve the model."""
        quality = cfg.QUALITY_ALIASES.get(quality, quality)
        self.emit({"type": "render_start", "quality": quality})
        name = self.project.export_path(quality)
        self._cancel.clear()
        res = self._render(quality, timeout=cfg.FINAL_TIMEOUT_S, output_name=name,
                           on_start=lambda p: setattr(self, "_proc", p))
        self._proc = None
        if self._cancel.is_set():
            self.emit({"type": "cancelled"})
            return
        if res.ok and res.video:
            dest = self.project.root / "exports" / res.video.name
            plan = self.project.plan
            clips = [c for c in plan["clips"] if self.project.clip_path(c).exists()]
            overlays = [o for o in plan["overlays"] if (self.project.overlay_dir / o["file"]).exists()]
            if clips or overlays:
                self.emit({"type": "render_progress", "phase": "audio" if not overlays else "overlay", "anim": 0})
                starts = audio.clip_starts(clips, res.sections)
                ov_starts = audio.clip_starts(overlays, res.sections)
                try:
                    audio.compose(res.video, [(self.project.clip_path(c), t, c.get("gain", 1),
                                               c.get("trim_start", 0), c.get("length", 0))
                                              for c, t in zip(clips, starts)],
                                  [{**o, "path": self.project.overlay_dir / o["file"], "start": t}
                                   for o, t in zip(overlays, ov_starts)], dest,
                                  on_progress=lambda pct: self.emit({"type": "render_progress", "phase": "overlay",
                                                                     "pct": pct, "anim": 0}))
                except Exception as e:  # noqa: BLE001 - still give the user the plain video
                    shutil.copy2(res.video, dest)
                    self.emit({"type": "error", "message": f"A hangsávot / fedővideót nem sikerült a videóhoz adni ({e}). "
                                                           "A videó nélkülük készült el."})
            else:
                shutil.copy2(res.video, dest)
            self.emit({"type": "export_done", "video": str(dest), "seconds": round(res.seconds, 1),
                       "audio": bool(clips), "overlays": bool(overlays),
                       "exports": self.project.exports_list()})
        else:
            self.emit({"type": "error", "message": "Final render failed:\n" + res.error_report(30)})

    # --------------------------------------------------------------- internals
    def _call_model(self, force_text: bool):
        kwargs = dict(
            model=self.model,
            max_tokens=cfg.MAX_TOKENS,
            system=[{"type": "text", "text": SYSTEM_PROMPT, "cache_control": {"type": "ephemeral"}},
                    {"type": "text", "text": self._project_block()}],
            tools=TOOLS,
            messages=self._prepared_messages(),
        )
        if cfg.EFFORT:
            kwargs["output_config"] = {"effort": cfg.EFFORT}
        if force_text:
            kwargs["tool_choice"] = {"type": "none"}
        chars, last = 0, 0.0
        with self.client.messages.stream(**kwargs) as stream:
            for event in stream:
                if self._cancel.is_set():
                    break
                if event.type == "content_block_start" and event.content_block.type == "tool_use":
                    chars = 0
                    self.emit({"type": "tool_start", "name": event.content_block.name})
                elif event.type == "content_block_delta" and event.delta.type == "text_delta":
                    self.emit({"type": "text_delta", "text": event.delta.text})
                elif event.type == "content_block_delta" and event.delta.type == "input_json_delta":
                    chars += len(event.delta.partial_json)
                    now = time.monotonic()
                    if now - last > 0.5:   # live "writing code: 3.2 kB" feedback
                        last = now
                        self.emit({"type": "tool_progress", "chars": chars})
            if self._cancel.is_set():
                raise Cancelled()
            msg = stream.get_final_message()
        self._account(msg)
        return msg

    def _prepared_messages(self) -> list[dict]:
        """Keep images only in the latest message (cost), and mark a cache breakpoint at the end."""
        msgs = strip_images(self.messages[:-1]) + [copy.deepcopy(self.messages[-1])]
        last = msgs[-1]["content"]
        if isinstance(last, list) and last:
            last[-1] = {**last[-1], "cache_control": {"type": "ephemeral"}}
        return msgs

    def _run_tool(self, tu: dict, failures: int) -> tuple[bool, dict]:
        name, args = tu["name"], tu["input"]
        try:
            if name == "write_scene":
                code = args["code"]
            elif name == "edit_scene":
                code = _apply_edits(self.project.read_code(), _parse_edits(args.get("edits")))
            else:
                raise ToolError(f"Unknown tool {name}")
            check = check_code(code)
            if not check.ok:
                raise ToolError("The code was rejected by the safety check and NOT saved:\n" + check.message())
        except ToolError as e:
            shown = ("Hibás szerkesztési lépés a modelltől – újrapróbálja." if EDITS_FORMAT in str(e)
                     else str(e).splitlines()[0])
            self.emit({"type": "render_failed", "error": shown})
            return False, _error_result(tu["id"], str(e) + self._budget_note(failures + 1))
        except (KeyError, TypeError) as e:
            self.emit({"type": "render_failed", "error": "Hibás eszközhívás a modelltől – újrapróbálja."})
            return False, _error_result(tu["id"], f"Malformed tool input ({e}). " + EDITS_FORMAT
                                        + self._budget_note(failures + 1))

        self.project.write_code(code)
        self.emit({"type": "render_start", "quality": cfg.PREVIEW_QUALITY})
        res = self._render(on_start=self._render_started)
        self._proc = None
        self._check_cancel()

        if not res.ok:
            short = (res.error or "").strip().splitlines()[-1:] or ["unknown error"]
            self.emit({"type": "render_failed", "error": short[0]})
            return False, _error_result(tu["id"], "Render FAILED. The code was saved, so you can fix it with "
                                        "edit_scene.\n\n" + res.error_report() + self._budget_note(failures + 1))

        version = self.project.save_version(res.video, res.timeline, res.sections)
        # frames at the end of every scene (the most is on screen there), else spread over the video
        frames, duration = sample_frames(res.video, times=review_times(res.sections))
        lane_warning = self._check_safe_lanes(frames)
        self.emit({"type": "render_done", "version": version, "seconds": round(res.seconds, 1),
                   "duration": round(duration, 1), "video": str(self.project.version_video(version))})

        def scene_at(t):
            return next((s.get("name") for s in res.sections if abs(s["start"] + s["duration"] - t) < 0.2), None)
        moments = ", ".join(f"{f.time_s:.1f}s" + (f" (end of „{scene_at(f.time_s)}”)" if scene_at(f.time_s) else "")
                            for f in frames)
        problems = list(res.layout)
        if lane_warning:
            problems.append("SAFE LANE VIOLATION: " + lane_warning)
        self._open_problems = problems
        text = (f"Render OK (version {version}, video length {duration:.1f} s). The user can see this preview now. "
                f"Frames below: {moments}.")
        if problems:
            text += ("\n\nThe app's automatic layout check found these problems:\n- " + "\n- ".join(problems) +
                     "\n\nFix ALL of them, plus anything else wrong you see in the frames, in ONE edit_scene call. "
                     "(Overlaps of a label with its own formula or intentional stacking can be ignored.)")
        else:
            text += ("\n\nThe automatic layout check found no overlapping text and nothing outside the frame. "
                     "Look at the frames once for wrong math, unreadable or misplaced items. If nothing is clearly "
                     "wrong, reply to the user now: every extra render is another paid round for them. Matters of "
                     "taste are better offered as a suggestion in your reply than fixed unasked.")
        blocks: list[dict] = [{"type": "text", "text": text}]
        for f in frames:
            blocks.append({"type": "image", "source": {"type": "base64", "media_type": "image/png", "data": f.png_b64}})
        return True, {"type": "tool_result", "tool_use_id": tu["id"], "content": blocks}

    @staticmethod
    def _budget_note(attempt: int) -> str:
        left = cfg.MAX_CONSECUTIVE_FAILURES - attempt
        if left <= 0:
            return ("\n\nRetry budget used up. Do not call tools again; explain the problem to the user "
                    "in plain language and suggest how to proceed.")
        return f"\n\n(Failed attempt {attempt}; {left} automatic retries left.)"

    def _repair_history(self) -> None:
        """After an API error, make sure no tool_use is left without a tool_result."""
        if self.messages and self.messages[-1]["role"] == "assistant":
            pending = [b for b in self.messages[-1]["content"] if b.get("type") == "tool_use"]
            if pending:
                self.messages.append({"role": "user", "content": [
                    _error_result(b["id"], "Interrupted by an error.") for b in pending]})


EDITS_FORMAT = ('edit_scene needs "edits" as a JSON ARRAY of objects, e.g. '
                '{"edits": [{"old_str": "exact old text", "new_str": "replacement"}]}, '
                'not a string. Send the call again in that form.')


def _parse_edits(edits) -> list[dict]:
    """The edits of an edit_scene call. Accepts the array also when it arrives JSON-encoded as a
    string; anything else becomes a ToolError the model can act on."""
    if isinstance(edits, str):
        try:
            edits = json.loads(edits)
        except ValueError:
            raise ToolError("The edits could not be read: they arrived as a malformed string. "
                            + EDITS_FORMAT) from None
    if isinstance(edits, dict):
        edits = [edits]
    if (not isinstance(edits, list) or not edits
            or not all(isinstance(e, dict) and isinstance(e.get("old_str"), str)
                       and isinstance(e.get("new_str"), str) for e in edits)):
        raise ToolError("No usable edits. " + EDITS_FORMAT)
    return edits


def _apply_edits(original: str, edits: list[dict]) -> str:
    code = original
    for i, e in enumerate(edits, 1):
        old, new = e["old_str"], e["new_str"]
        count = code.count(old)
        if count != 1:
            problem = "was not found" if count == 0 else f"appears {count} times"
            raise ToolError(f"Edit {i}: old_str {problem}; no edits were applied. Current code:\n"
                            f"```python\n{original}\n```")
        code = code.replace(old, new, 1)
    return code


def _error_result(tool_use_id: str, text: str) -> dict:
    return {"type": "tool_result", "tool_use_id": tool_use_id, "is_error": True,
            "content": [{"type": "text", "text": text}]}


def _serialize(blocks) -> list[dict]:
    out = []
    for b in blocks:
        if b.type == "text" and b.text:
            out.append({"type": "text", "text": b.text})
        elif b.type == "tool_use":
            out.append({"type": "tool_use", "id": b.id, "name": b.name, "input": b.input})
    return out
