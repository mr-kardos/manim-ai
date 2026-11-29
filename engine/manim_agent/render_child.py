"""Runs in a separate process: renders MainScene from a scene file.

Prints plain-text tracebacks (line numbers point into the scene file), progress lines
    @@PROGRESS {"phase": ..., "detail": ..., "anim": n, "anims": n|null, "pct": 0-100|null,
                "video_s": s, "tex": n, "elapsed": s, "phase_s": s}
(on every change and as a heartbeat every 2 s, so a step that hangs is visible), and a
final machine-readable line:  @@RESULT {"ok": ..., "video": ..., "error": ..., "timeline": [...]}

The timeline lists every play/wait call with its line in the scene file, its scene, and its start
time and length in the video, so the app's manual editor can jump to the moment an object appears.
--speed scales every animation and pause (2 = twice as fast) without touching the code.

Scenes: the video is split into scenes at `self.next_section("name")` calls, or, in code without
them, at the pauses (a scene ends with its last wait before the next animation). The scene plan in
MANIM_AGENT_PLAN ({"speeds": {"<i>": x}, "pauses": {"<i>": s}}) speeds scene i up or down and holds
its last frame for s extra seconds; the result lists the scenes as "sections".

Phases: import (loading Manim), build (running scene code between animations),
tex (compiling a formula), text (laying out text), animate, wait, combine (writing the video).
"""
import argparse
import ast
import json
import sys
import threading
import time
import traceback


class Progress:
    def __init__(self):
        self.lock = threading.Lock()
        self.t0 = time.monotonic()
        self.phase, self.detail, self.phase_t0 = "import", "", self.t0
        self.anim, self.anims = 0, None
        self.frames, self.anim_frames, self.anim_total = 0, 0, 0
        self.tex, self.fps = 0, 15.0
        self.in_wait = False   # Scene.wait() calls play(Wait()) internally: count it once
        self.last_emit = 0.0
        self.speed = 1.0
        self.scene_file = None
        self.timeline, self.t = [], 0.0
        # scenes
        self.named = False            # True: scenes come from next_section(); False: split at waits
        self.plan_speeds, self.plan_pauses = {}, {}
        self.sections, self.section = [], None
        self.after_wait = False       # waits mode: the open scene ends before the next animation
        self.hold = None              # Scene.wait as Manim defines it, for the inserted pauses

    # --- scenes ------------------------------------------------------------------
    def factor(self):
        idx = self.section["index"] if self.section else len(self.sections)
        return self.speed * self.plan_speeds.get(str(idx), 1.0)

    def open_section(self, name=None):
        idx = len(self.sections)
        self.section = {"index": idx, "name": name or f"{idx + 1}. jelenet", "start": round(self.t, 3),
                        "duration": 0.0, "speed": self.plan_speeds.get(str(idx), 1.0), "pause": 0.0}
        self.sections.append(self.section)

    def close_section(self, scene):
        sec, self.section, self.after_wait = self.section, None, False
        if sec is None:
            return
        sec["duration"] = round(self.t - sec["start"], 3)
        if sec["duration"] > 0:
            LAYOUT.check_fill(scene, sec["name"], self.t)
        pause = self.plan_pauses.get(str(sec["index"]), 0.0)
        if pause > 0 and self.hold is not None:
            sec["pause"] = pause
            self.record("pause", pause, section=sec["index"])
            with self.lock:
                self.anim_frames, self.anim_total = 0, max(1, round(pause * self.fps))
            self.set("wait", f"szünet, {pause:g} mp")
            self.in_wait = True
            try:
                self.hold(scene, pause)
            finally:
                self.in_wait = False
                self.set("build")

    def before_step(self, scene):
        """Called before every play/wait: opens the scene it belongs to."""
        if self.after_wait and not self.named:
            self.close_section(scene)
        if self.section is None:
            self.open_section()

    def record(self, kind, duration, section=None):
        line = None
        f = sys._getframe(2)
        while f is not None:
            if f.f_code.co_filename == self.scene_file:
                line = f.f_lineno
                break
            f = f.f_back
        with self.lock:
            if section is None and self.section is not None:
                section = self.section["index"]
            if len(self.timeline) < 2000:
                self.timeline.append({"kind": kind, "line": line if kind != "pause" else None,
                                      "start": round(self.t, 3), "duration": round(duration, 3),
                                      "section": section})
            self.t += duration

    def set(self, phase, detail=""):
        with self.lock:
            self.phase, self.detail, self.phase_t0 = phase, detail, time.monotonic()
        self.emit(force=True)

    def emit(self, force=False):
        now = time.monotonic()
        with self.lock:
            if not force and now - self.last_emit < 0.7:
                return
            self.last_emit = now
            pct = None
            if self.phase in ("animate", "wait") and self.anim_total:
                pct = min(100, round(100 * self.anim_frames / self.anim_total))
            data = {"phase": self.phase, "detail": self.detail, "anim": self.anim, "anims": self.anims,
                    "pct": pct, "video_s": round(self.frames / self.fps, 1), "tex": self.tex,
                    "elapsed": round(now - self.t0), "phase_s": round(now - self.phase_t0)}
        print("@@PROGRESS " + json.dumps(data, ensure_ascii=False), flush=True)

    def heartbeat(self):
        while True:
            time.sleep(2)
            self.emit(force=True)


TEX_WRAPPER = __import__("re").compile(r"\\special\{dvisvgm:raw[^}]*\}")   # Manim's internal markers


class LayoutCheck:
    """Geometric check of what is on screen after every animation: text or formulas that overlap
    each other, and objects that stick out of the frame. Reported to the model with the time and the
    line of the play() call, so it can fix every problem in one edit instead of finding them one by
    one in the preview frames (each extra round is another paid API call)."""
    MAX = 12

    FILL = 0.6   # the content of a finished scene should span at least this much of the usable height/width
    # Largest font sizes (on the 8-unit short side) before text counts as blown up to fill space.
    MAX_TEXT_FONT = 56     # Text / MarkupText / Paragraph / Tex
    MAX_MATH_FONT = 80     # MathTex (default 48; one highlighted key result may go up to ~72)

    def __init__(self):
        self.issues, self.seen = [], set()
        self.lanes = {}   # safe lanes of a vertical video (config.SAFE_LANES), not usable space

    def _frame(self, scene):
        from manim import config
        frame = getattr(scene.camera, "frame", None)
        if frame is not None and hasattr(frame, "width"):
            c = frame.get_center()
            return float(c[0]), float(c[1]), float(frame.width), float(frame.height)
        return 0.0, 0.0, float(config.frame_width), float(config.frame_height)

    def check_fill(self, scene, name, t):
        """At the end of a scene: does the content use the frame, top to bottom and side to side?
        A wide but flat strip of content (or a narrow column) leaves the video looking empty."""
        if len(self.issues) >= self.MAX:
            return
        try:
            from manim import ThreeDScene
            if isinstance(scene, ThreeDScene):
                return
            mobs = [m for m in scene.mobjects if self._visible(m)]
            boxes = [b for b in (self._box(m) for m in mobs) if b]
            texts = self._texts(mobs)
            self.check_font_sizes(scene, name, t, texts)
            # a title card or a single closing line is fine as it is
            if not boxes or (len(texts) <= 2 and len(texts) == len(mobs)):
                return
            cx, cy, fw, fh = self._frame(scene)
            top = cy + fh / 2 - 0.4 - self.lanes.get("top", 0) * fh
            bottom = cy - fh / 2 + 0.4 + self.lanes.get("bottom", 0) * fh
            left = cx - fw / 2 + 0.5
            right = cx + fw / 2 - 0.5 - self.lanes.get("right", 0) * fw
            # a title band at the top is not content: measure the space under it
            text_ids = {id(m) for m in texts}
            titles = [(m, b) for m, b in zip(mobs, (self._box(m) for m in mobs))
                      if b and id(m) in text_ids and b[3] > top - 0.6 and b[3] - b[1] < 1.6]
            if titles and len(titles) < len(mobs):
                title_ids = {id(m) for m, _ in titles}
                top = min(b[1] for _, b in titles) - 0.2
                boxes = [b for m, b in zip(mobs, (self._box(m) for m in mobs)) if b and id(m) not in title_ids]
            # only text and formulas (no figure): they are not scaled up to fill the frame, so only
            # ask for them to be spread over the height
            text_only = all(self._is_textual(m) for m in mobs)
            x0 = max(left, min(b[0] for b in boxes)); x1 = min(right, max(b[2] for b in boxes))
            y0 = max(bottom, min(b[1] for b in boxes)); y1 = min(top, max(b[3] for b in boxes))
            fill_h = max(0.0, y1 - y0) / max(1e-6, top - bottom)
            fill_w = max(0.0, x1 - x0) / max(1e-6, right - left)
            short = []
            if fill_h < self.FILL:
                short.append(f"{round(100 * fill_h)}% of the usable height (y {y0:.1f} … {y1:.1f} of "
                             f"{bottom:.1f} … {top:.1f})")
            if fill_w < self.FILL and not text_only:
                short.append(f"{round(100 * fill_w)}% of the usable width (x {x0:.1f} … {x1:.1f} of "
                             f"{left:.1f} … {right:.1f})")
            if short and text_only:
                self._add(("fill", name), f"end of scene „{name}” at {t:.1f} s: the text/formulas cover only "
                          + " and ".join(short) + ". Spread them over the height (arrange(DOWN, buff=...) "
                          "with larger buffs, or add a supporting figure); do NOT enlarge the fonts to fill space")
            elif short:
                self._add(("fill", name), f"end of scene „{name}” at {t:.1f} s: the content covers only "
                          + " and ".join(short) + ". Fill the frame: scale the figure/diagram/graph up "
                          "(scale_to_fit_height / scale_to_fit_width against the free space), place text "
                          "beside or below the figure, and spread the parts to use the empty bands. Keep "
                          "text and formulas at normal font sizes: never blow them up to fill space")
        except Exception:  # noqa: BLE001 - a check must never break a render
            pass

    @staticmethod
    def _is_textual(m, depth=0):
        """Text/formula, or a group made only of them (a highlight box or underline is not)."""
        from manim import DecimalNumber, MarkupText, MathTex, Paragraph, SingleStringMathTex, Tex, Text
        if isinstance(m, (Text, MarkupText, Paragraph, MathTex, SingleStringMathTex, Tex, DecimalNumber)):
            return True
        subs = [c for c in m.submobjects]
        if not subs or depth > 6:
            return not len(getattr(m, "points", ()))    # empty container: neutral; a shape: not text
        return all(LayoutCheck._is_textual(c, depth + 1) for c in subs)

    def check_font_sizes(self, scene, name, t, texts):
        """Text or formulas blown up far beyond reading size (usually to fill an empty frame)."""
        from manim import MathTex, SingleStringMathTex, Tex
        _, _, fw, fh = self._frame(scene)
        zoom = 8.0 / max(1e-6, min(fw, fh))     # camera zoom changes the size on screen
        big = []
        for m in texts:
            try:
                fs = float(m.font_size) * zoom
            except Exception:  # noqa: BLE001 - DecimalNumber etc. without a usable font_size
                continue
            is_math = isinstance(m, (MathTex, SingleStringMathTex)) and not isinstance(m, Tex)
            limit = self.MAX_MATH_FONT if is_math else self.MAX_TEXT_FONT
            if fs > limit:
                label = getattr(m, "tex_string", None) or getattr(m, "text", None) or type(m).__name__
                big.append(f"„{str(label)[:40]}” ≈ font_size {round(fs)}")
        if big:
            self._add(("font", name), f"end of scene „{name}” at {t:.1f} s: oversized text/formulas: "
                      + "; ".join(big[:4]) + f". Use normal sizes (text ≤ {self.MAX_TEXT_FONT - 16}, formulas "
                      "≤ 60, one key result up to 72); fill empty space with spacing or a figure instead")

    @staticmethod
    def _visible(m):
        try:
            return any((x.get_fill_opacity() or 0) > 0.05 or (x.get_stroke_opacity() or 0) > 0.05
                       for x in m.get_family() if len(getattr(x, "points", ())))
        except Exception:  # noqa: BLE001
            return True

    @staticmethod
    def _box(m):
        import numpy as np
        pts = [x.points for x in m.get_family() if len(getattr(x, "points", ()))]
        if not pts:
            return None
        allp = np.concatenate(pts)
        lo, hi = allp.min(axis=0), allp.max(axis=0)
        return float(lo[0]), float(lo[1]), float(hi[0]), float(hi[1])

    @staticmethod
    def _label(m):
        name = type(m).__name__
        text = getattr(m, "tex_string", None) or getattr(m, "original_text", None) or getattr(m, "text", None)
        if text is None and name in ("DecimalNumber", "Integer"):
            try:
                text = str(m.get_value())
            except Exception:  # noqa: BLE001
                text = None
        text = TEX_WRAPPER.sub("", str(text or "")).strip()
        return f'{name}("{short(text, 30)}")' if text else name

    @staticmethod
    def _texts(mobs):
        from manim import DecimalNumber, MarkupText, MathTex, Paragraph, SingleStringMathTex, Tex, Text
        kinds = (Text, MarkupText, Paragraph, MathTex, SingleStringMathTex, Tex, DecimalNumber)
        out = []
        def walk(m, depth=0):
            if isinstance(m, kinds):
                out.append(m)
            elif depth < 6:
                for c in m.submobjects:
                    walk(c, depth + 1)
        for m in mobs:
            walk(m)
        return out

    def check(self, scene, t, line):
        if len(self.issues) >= self.MAX:
            return
        try:
            from manim import ThreeDScene, config
            if isinstance(scene, ThreeDScene):
                return
            frame = getattr(scene.camera, "frame", None)
            if frame is not None and hasattr(frame, "width"):
                c = frame.get_center()
                cx, cy, fw, fh = float(c[0]), float(c[1]), float(frame.width), float(frame.height)
            else:
                cx, cy, fw, fh = 0.0, 0.0, float(config.frame_width), float(config.frame_height)
            x0, y0, x1, y1 = cx - fw / 2, cy - fh / 2, cx + fw / 2, cy + fh / 2
            mobs = [m for m in scene.mobjects if self._visible(m)]
            where = f"at {t:.1f} s" + (f" (after the play() on line {line})" if line else "")
            for m in mobs:
                b = self._box(m)
                if not b:
                    continue
                out = max(x0 - b[0], b[2] - x1, y0 - b[1], b[3] - y1)
                if out > 0.05:
                    lab = self._label(m)
                    self._add(("out", lab), f"{where}: {lab} sticks out of the frame by {out:.2f} units")
            texts = [(m, self._box(m)) for m in self._texts(mobs) if self._visible(m)]
            texts = [(m, b) for m, b in texts if b and b[2] - b[0] > 0.01 and b[3] - b[1] > 0.01]
            for i in range(len(texts)):
                for j in range(i + 1, len(texts)):
                    (a, ba), (c2, bc) = texts[i], texts[j]
                    w = min(ba[2], bc[2]) - max(ba[0], bc[0])
                    h = min(ba[3], bc[3]) - max(ba[1], bc[1])
                    if w <= 0 or h <= 0:
                        continue
                    small = min((ba[2] - ba[0]) * (ba[3] - ba[1]), (bc[2] - bc[0]) * (bc[3] - bc[1])) or 1e-6
                    if w * h / small > 0.15:
                        la, lc = self._label(a), self._label(c2)
                        self._add(("overlap", la, lc),
                                  f"{where}: {la} and {lc} overlap ({min(100, round(100 * w * h / small))}% of the smaller one)")
            self._check_strokes(mobs, texts, where)
        except Exception:  # noqa: BLE001 - a check must never break a render
            pass

    @staticmethod
    def _hits_box(p, q, box):
        """Liang-Barsky: does the segment p-q pass through the box (x0, y0, x1, y1)?"""
        t0, t1 = 0.0, 1.0
        dx, dy = q[0] - p[0], q[1] - p[1]
        for d, lo, hi, v in ((dx, box[0], box[2], p[0]), (dy, box[1], box[3], p[1])):
            if abs(d) < 1e-12:
                if v < lo or v > hi:
                    return False
                continue
            a, b = (lo - v) / d, (hi - v) / d
            if a > b:
                a, b = b, a
            t0, t1 = max(t0, a), min(t1, b)
            if t0 > t1:
                return False
        return True

    def _check_strokes(self, mobs, texts, where):
        """Lines, arcs and angle marks that run through a label (e.g. a vertex letter inside an angle
        arc, a side's label sitting on another line), and angle marks drawn on the reflex side."""
        from manim import Angle, CoordinateSystem, VMobject
        text_ids = set()
        for m, _ in texts:
            text_ids.update(id(x) for x in m.get_family())
        strokes = []
        def walk(m, depth=0):
            if isinstance(m, CoordinateSystem) or id(m) in text_ids:
                return   # axes and grids carry their own labels on purpose
            if isinstance(m, Angle):
                try:
                    if abs(m.get_value()) > 3.1426:
                        lab = self._label(m)
                        self._add(("reflex", id(m)), f"{where}: an {lab} mark is drawn on the outer "
                                  f"{round(abs(m.get_value()) * 57.2958)}° side; mark the inner angle "
                                  "(swap the lines, or use other_angle / quadrant)")
                except Exception:  # noqa: BLE001
                    pass
            if isinstance(m, VMobject) and len(getattr(m, "points", ())) >= 2:
                try:
                    if (m.get_stroke_opacity() or 0) > 0.05 and (m.get_stroke_width() or 0) > 0.5:
                        strokes.append(m)
                except Exception:  # noqa: BLE001
                    pass
            if depth < 8:
                for c in m.submobjects:
                    walk(c, depth + 1)
        for m in mobs:
            walk(m)
        for t, b in texts:
            # shrink the label box, so a line passing just beside the glyphs is not reported
            sx, sy = (b[2] - b[0]) * 0.18, (b[3] - b[1]) * 0.18
            box = (b[0] + sx, b[1] + sy, b[2] - sx, b[3] - sy)
            if box[2] <= box[0] or box[3] <= box[1]:
                continue
            for m in strokes:
                pts = m.points
                if (pts[:, 0].max() < box[0] or pts[:, 0].min() > box[2]
                        or pts[:, 1].max() < box[1] or pts[:, 1].min() > box[3]):
                    continue
                if any(self._hits_box(pts[i], pts[i + 1], box) for i in range(len(pts) - 1)):
                    lt, lm = self._label(t), self._label(m)
                    self._add(("cross", lt, lm), f"{where}: {lm} (a line or arc) runs through {lt}; "
                              "move the label off the line")
                    break

    def _add(self, key, text):
        if key in self.seen or len(self.issues) >= self.MAX:
            return
        self.seen.add(key)
        self.issues.append(text)


LAYOUT = LayoutCheck()


def short(text, n=40):
    text = " ".join(str(text).split())
    return text if len(text) <= n else text[: n - 1] + "…"


def scene_name(name, idx):
    name = " ".join(str(name or "").split())
    return name[:60] if name and name != "unnamed" else f"{idx + 1}. jelenet"


def uses_sections(source):
    """True when the scene marks its parts with self.next_section(...)."""
    try:
        tree = ast.parse(source)
    except SyntaxError:
        return False
    return any(isinstance(n, ast.Call) and isinstance(n.func, ast.Attribute) and n.func.attr == "next_section"
               for n in ast.walk(tree))


def read_plan():
    """Per-scene speeds and pauses from MANIM_AGENT_PLAN (set by renderer.render)."""
    import os
    try:
        plan = json.loads(os.environ.get("MANIM_AGENT_PLAN") or "{}")
    except ValueError:
        return {}, {}

    def nums(d):
        out = {}
        for k, v in (d or {}).items():
            try:
                out[str(int(k))] = float(v)
            except (TypeError, ValueError):
                pass
        return out
    speeds = {k: min(4.0, max(0.25, v)) for k, v in nums(plan.get("speeds")).items()}
    pauses = {k: min(60.0, max(0.0, v)) for k, v in nums(plan.get("pauses")).items()}
    return speeds, pauses


def count_animations(source):
    """Number of self.play / self.wait calls, or None when some are inside a loop (unknown total)."""
    try:
        tree = ast.parse(source)
    except SyntaxError:
        return None
    total = 0
    for node in ast.walk(tree):
        if isinstance(node, (ast.For, ast.While, ast.ListComp, ast.GeneratorExp)):
            for sub in ast.walk(node):
                if isinstance(sub, ast.Call) and isinstance(sub.func, ast.Attribute) and sub.func.attr in ("play", "wait"):
                    return None
        if isinstance(node, ast.Call) and isinstance(node.func, ast.Attribute) and node.func.attr in ("play", "wait"):
            total += 1
    return total or None


def animation_names(args):
    names = []
    for a in args:
        n = type(a).__name__
        names.append(".animate" if n == "_AnimationBuilder" else n)
    uniq = list(dict.fromkeys(names))
    return ", ".join(uniq[:3]) + ("…" if len(uniq) > 3 else "")


def run_time_of(anim):
    rt = getattr(anim, "run_time", None)
    if rt is None:   # mobject.animate builders keep their arguments in anim_args
        rt = (getattr(anim, "anim_args", None) or {}).get("run_time", 1.0)
    return float(rt or 1.0)


def install_hooks(p: Progress, config) -> None:
    """Best effort: if Manim's internals change, rendering still works, just with less detail."""
    p.fps = float(config.frame_rate or 15)
    try:
        from manim import Scene, SceneFileWriter

        orig_play = Scene.play
        def play(self, *args, **kwargs):
            if p.in_wait:
                return orig_play(self, *args, **kwargs)
            p.before_step(self)
            run_time = kwargs.get("run_time")
            if run_time is None:
                run_time = max([run_time_of(a) for a in args] or [1.0])
            if p.factor() != 1.0:
                run_time = float(run_time) / p.factor()
                kwargs["run_time"] = run_time
            p.record("play", float(run_time))
            with p.lock:
                p.anim += 1
                p.anim_frames, p.anim_total = 0, max(1, round(float(run_time) * p.fps))
            p.set("animate", animation_names(args))
            line = p.timeline[-1]["line"] if p.timeline else None
            try:
                return orig_play(self, *args, **kwargs)
            finally:
                p.set("build")
                LAYOUT.check(self, p.t, line)
        Scene.play = play

        orig_wait = Scene.wait
        p.hold = orig_wait
        def wait(self, duration=1.0, *args, **kwargs):
            p.before_step(self)
            duration = float(duration) / p.factor()
            p.record("wait", duration)
            with p.lock:
                p.anim += 1
                p.anim_frames, p.anim_total = 0, max(1, round(float(duration) * p.fps))
            p.set("wait", f"{duration:g} mp")
            p.in_wait = True
            try:
                return orig_wait(self, duration, *args, **kwargs)
            finally:
                p.in_wait = False
                p.after_wait = True
                p.set("build")
        Scene.wait = wait

        orig_section = Scene.next_section
        def next_section(self, name="unnamed", *args, **kwargs):
            if p.named:
                if p.section is not None and p.t == p.section["start"]:
                    p.section["name"] = scene_name(name, p.section["index"])   # nothing shown yet: rename
                else:
                    p.close_section(self)
                    p.open_section(scene_name(name, len(p.sections)))
            return orig_section(self, name, *args, **kwargs)
        Scene.next_section = next_section

        orig_write = SceneFileWriter.write_frame
        def write_frame(self, pixels, *args, **kwargs):
            n = kwargs.get("repeat", 1)
            with p.lock:
                p.frames += n
                p.anim_frames += n
            p.emit()
            return orig_write(self, pixels, *args, **kwargs)
        SceneFileWriter.write_frame = write_frame

        orig_combine = SceneFileWriter.combine_to_movie
        def combine_to_movie(self, *args, **kwargs):
            p.set("combine")
            return orig_combine(self, *args, **kwargs)
        SceneFileWriter.combine_to_movie = combine_to_movie
    except Exception:  # noqa: BLE001
        pass

    try:
        import manim.mobject.text.tex_mobject as tm
        orig_tex = tm.tex_to_svg_file
        def tex_to_svg_file(expression, *args, **kwargs):
            prev = (p.phase, p.detail)
            with p.lock:
                p.tex += 1
            p.set("tex", short(TEX_WRAPPER.sub("", expression)))
            try:
                return orig_tex(expression, *args, **kwargs)
            finally:
                p.set(*prev)
        tm.tex_to_svg_file = tex_to_svg_file
    except Exception:  # noqa: BLE001
        pass

    try:
        import manim.mobject.text.text_mobject as txm
        for cls in (txm.Text, txm.MarkupText):
            orig_init = cls.__init__
            def init(self, text, *args, _orig=orig_init, **kwargs):
                prev = (p.phase, p.detail)
                p.set("text", short(text, 30))
                try:
                    return _orig(self, text, *args, **kwargs)
                finally:
                    p.set(*prev)
            cls.__init__ = init
    except Exception:  # noqa: BLE001
        pass


def apply_canvas_and_style(config, aspect: str) -> None:
    """Aspect ratio from the project, colours and font from the user's style settings
    (MANIM_AGENT_STYLE: the project's style with its colour theme, set by renderer.render)."""
    import os
    from pathlib import Path
    from manim_agent import config as cfg

    for k, v in cfg.canvas(aspect, config.pixel_height).items():
        setattr(config, k, v)

    try:
        style = json.loads(os.environ["MANIM_AGENT_STYLE"])
    except (KeyError, ValueError):
        style = cfg.load_style()
    if style.get("background"):
        config.background_color = style["background"]
    try:
        import manimpango
        for f in sorted((Path(__file__).parent / "fonts").glob("*.ttf")):
            manimpango.register_font(str(f))   # bundled TeX Gyre Bonum
    except Exception:  # noqa: BLE001
        pass
    from manim import MarkupText, MathTex, Tex, Text, ManimColor
    if style.get("text_color"):
        for cls in (Text, MarkupText, MathTex, Tex):
            cls.set_default(color=ManimColor(style["text_color"]))
    if style.get("text_font"):
        for cls in (Text, MarkupText):
            cls.set_default(font=style["text_font"])
    if style.get("math_font") == "bonum":
        config.tex_template = bonum_template()
    else:
        config.tex_template.add_to_preamble(VECTOR_MACRO)
    use_decimal_comma()
    use_dotted_right_angles()


# Formulas in TeX Gyre Bonum Math. Needs XeLaTeX (OpenType maths fonts), which also means
# accented letters work directly inside \text{...}. Fonts are loaded by file name from TeX's own tree.
BONUM_PREAMBLE = r"""
\usepackage{amsmath}
\usepackage{unicode-math}
\setmainfont{texgyrebonum}[Extension=.otf, UprightFont=*-regular, BoldFont=*-bold,
                            ItalicFont=*-italic, BoldItalicFont=*-bolditalic]
\setmathfont{texgyrebonum-math.otf}
"""

# Hungarian convention: one-letter vectors are underlined, so \vec{a} prints an underlined a.
# (Vectors named by endpoints use \overrightarrow{AB}, which is unchanged.)
VECTOR_MACRO = r"\renewcommand{\vec}[1]{\underline{#1}}"


def bonum_template():
    from manim import TexTemplate
    return TexTemplate(tex_compiler="xelatex", output_format=".xdv",
                       documentclass=r"\documentclass[preview]{standalone}",
                       preamble=BONUM_PREAMBLE + VECTOR_MACRO + "\n")


def use_dotted_right_angles() -> None:
    """Hungarian convention: a right angle is marked with an arc and a dot, never a square.
    Applies to RightAngle and to Angle(..., elbow=True) alike. The dot always has the arc's colour,
    also after set_color / set_stroke / .animate.set_color later in the scene."""
    try:
        from manim import PI, Angle, Dot
        orig = Angle.__init__

        def sync_dot(self):
            dots = [m for m in self.submobjects if isinstance(m, Dot)]
            if not dots:
                return
            try:
                color = self.get_stroke_color()
            except Exception:  # noqa: BLE001
                return
            for d in dots:
                d.set_fill(color=color)
                d.set_stroke(color=color, width=0)

        def init(self, line1, line2, *args, elbow=False, **kwargs):
            right = elbow or kwargs.get("dot")
            if elbow:
                kwargs["dot"] = True
                if kwargs.get("radius") is None:
                    kwargs["radius"] = 0.4
            orig(self, line1, line2, *args, elbow=False, **kwargs)
            # Angle measures counter-clockwise (other_angle: clockwise, negative value), so a right
            # angle can come out as the 270° side, drawn around the outside of the vertex. A right-angle
            # mark always belongs on the < 180° side: rebuild it with the other direction.
            if right and abs(self.get_value()) > PI + 1e-3:
                kwargs["other_angle"] = not kwargs.get("other_angle", False)
                for m in list(self.submobjects):
                    self.remove(m)
                orig(self, line1, line2, *args, elbow=False, **kwargs)
            sync_dot(self)
        Angle.__init__ = init

        for name in ("set_color", "set_stroke"):
            base = getattr(Angle, name)
            def method(self, *args, _base=base, **kwargs):
                out = _base(self, *args, **kwargs)
                if len(getattr(self, "points", ())):
                    sync_dot(self)
                return out
            setattr(Angle, name, method)
    except Exception:  # noqa: BLE001
        pass


def use_decimal_comma() -> None:
    """Hungarian convention for every automatic number (axis labels, DecimalNumber counters):
    3,14 instead of 3.14, and no English thousands separator."""
    try:
        from manim import DecimalNumber
        orig = DecimalNumber._get_num_string
        def num_string(self, number):
            return orig(self, number).replace(",", "").replace(".", ",")
        DecimalNumber._get_num_string = num_string
    except Exception:  # noqa: BLE001
        pass


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("scene_file")
    ap.add_argument("--media-dir", required=True)
    ap.add_argument("--quality", default="low_quality")
    ap.add_argument("--output-name", default="MainScene")
    ap.add_argument("--aspect", default="16:9")
    ap.add_argument("--speed", type=float, default=1.0)
    a = ap.parse_args()

    progress = Progress()
    progress.speed = min(4.0, max(0.25, a.speed))
    progress.scene_file = a.scene_file
    progress.emit(force=True)
    threading.Thread(target=progress.heartbeat, daemon=True).start()

    result = {"ok": False, "video": None, "error": None, "timeline": [], "sections": [], "layout": []}
    progress.plan_speeds, progress.plan_pauses = read_plan()
    try:
        from manim import config  # the first import can take a while (antivirus scans, caches)

        config.media_dir = a.media_dir
        config.quality = a.quality
        config.output_file = a.output_name
        config.progress_bar = "none"
        config.verbosity = "INFO"
        config.disable_caching = False
        config.preview = False
        config.write_to_movie = True
        import os
        if os.environ.get("MANIM_AGENT_TEX_DIR"):
            config.tex_dir = os.environ["MANIM_AGENT_TEX_DIR"]

        apply_canvas_and_style(config, a.aspect)
        try:
            from manim_agent import config as cfg
            LAYOUT.lanes = dict(cfg.SAFE_LANES.get(a.aspect) or {})
        except Exception:  # noqa: BLE001
            pass
        install_hooks(progress, config)

        with open(a.scene_file, encoding="utf-8") as f:
            source = f.read()
        progress.anims = count_animations(source)
        progress.named = uses_sections(source)
        progress.set("build")
        namespace = {"__name__": "scene_module"}
        exec(compile(source, a.scene_file, "exec"), namespace)

        scene = namespace["MainScene"]()
        construct = scene.construct
        def construct_and_close():
            construct()
            LAYOUT.check(scene, progress.t, None)   # objects added without a play() at the end
            progress.close_section(scene)   # the last scene's pause, if any
        scene.construct = construct_and_close
        scene.render()
        result["ok"] = True
        result["video"] = str(scene.renderer.file_writer.movie_file_path)
        result["timeline"] = progress.timeline
        result["sections"] = [sec for sec in progress.sections if sec["duration"] > 0 or sec["pause"] > 0]
        result["layout"] = LAYOUT.issues
    except BaseException:  # noqa: BLE001 - report everything back to the agent
        tb = traceback.format_exc()
        result["error"] = tb
        print(tb, file=sys.stdout)
    sys.stdout.flush()
    print("@@RESULT " + json.dumps(result), flush=True)


if __name__ == "__main__":
    main()
