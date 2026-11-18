"""Runs in a separate process: renders MainScene from a scene file.

Prints plain-text tracebacks (line numbers point into the scene file), progress lines
    @@PROGRESS {"phase": ..., "detail": ..., "anim": n, "anims": n|null, "pct": 0-100|null,
                "video_s": s, "tex": n, "elapsed": s, "phase_s": s}
(on every change and as a heartbeat every 2 s, so a step that hangs is visible), and a
final machine-readable line:  @@RESULT {"ok": ..., "video": ..., "error": ..., "timeline": [...]}

The timeline lists every play/wait call with its line in the scene file and its start time and
length in the video, so the app's manual editor can jump to the moment an object appears.
--speed scales every animation and pause (2 = twice as fast) without touching the code.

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

    def record(self, kind, duration):
        line = None
        f = sys._getframe(2)
        while f is not None:
            if f.f_code.co_filename == self.scene_file:
                line = f.f_lineno
                break
            f = f.f_back
        with self.lock:
            if len(self.timeline) < 2000:
                self.timeline.append({"kind": kind, "line": line, "start": round(self.t, 3),
                                      "duration": round(duration, 3)})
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


def short(text, n=40):
    text = " ".join(str(text).split())
    return text if len(text) <= n else text[: n - 1] + "…"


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
            run_time = kwargs.get("run_time")
            if run_time is None:
                run_time = max([run_time_of(a) for a in args] or [1.0])
            if p.speed != 1.0:
                run_time = float(run_time) / p.speed
                kwargs["run_time"] = run_time
            p.record("play", float(run_time))
            with p.lock:
                p.anim += 1
                p.anim_frames, p.anim_total = 0, max(1, round(float(run_time) * p.fps))
            p.set("animate", animation_names(args))
            try:
                return orig_play(self, *args, **kwargs)
            finally:
                p.set("build")
        Scene.play = play

        orig_wait = Scene.wait
        def wait(self, duration=1.0, *args, **kwargs):
            duration = float(duration) / p.speed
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
                p.set("build")
        Scene.wait = wait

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
    Applies to RightAngle and to Angle(..., elbow=True) alike."""
    try:
        from manim import PI, Angle
        orig = Angle.__init__
        def init(self, line1, line2, *args, elbow=False, **kwargs):
            if elbow:
                # without the square, Angle measures counter-clockwise, which can be the 270° side:
                # measure first and take the other side if needed, so the arc marks the 90° angle
                probe_kw = {k: kwargs[k] for k in ("quadrant", "other_angle") if k in kwargs}
                probe = Angle(line1, line2, *args, **probe_kw)
                if probe.get_value() > PI:
                    kwargs["other_angle"] = not kwargs.get("other_angle", False)
                kwargs["dot"] = True
                kwargs.setdefault("dot_color", kwargs.get("color") or kwargs.get("stroke_color") or "#FFFFFF")
                if kwargs.get("radius") is None:
                    kwargs["radius"] = 0.4
            return orig(self, line1, line2, *args, elbow=False, **kwargs)
        Angle.__init__ = init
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

    result = {"ok": False, "video": None, "error": None, "timeline": []}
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
        install_hooks(progress, config)

        with open(a.scene_file, encoding="utf-8") as f:
            source = f.read()
        progress.anims = count_animations(source)
        progress.set("build")
        namespace = {"__name__": "scene_module"}
        exec(compile(source, a.scene_file, "exec"), namespace)

        scene = namespace["MainScene"]()
        scene.render()
        result["ok"] = True
        result["video"] = str(scene.renderer.file_writer.movie_file_path)
        result["timeline"] = progress.timeline
    except BaseException:  # noqa: BLE001 - report everything back to the agent
        tb = traceback.format_exc()
        result["error"] = tb
        print(tb, file=sys.stdout)
    sys.stdout.flush()
    print("@@RESULT " + json.dumps(result), flush=True)


if __name__ == "__main__":
    main()
