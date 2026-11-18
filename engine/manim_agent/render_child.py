"""Runs in a separate process: renders MainScene from a scene file.

Prints plain-text tracebacks (line numbers point into the scene file) and a
final machine-readable line:  @@RESULT {"ok": ..., "video": ..., "error": ...}
"""
import argparse
import json
import sys
import traceback


def _install_progress_hooks(config) -> None:
    """Reports progress as  @@PROGRESS {"anim": n, "video_s": s, "tex": n, "elapsed": s}  lines:
    which animation is being rendered, how many seconds of video are done, and how many
    formulas LaTeX has compiled. Best effort: if Manim's internals change, rendering still works."""
    import time
    state = {"anim": 0, "frames": 0, "tex": 0, "last": 0.0, "t0": time.monotonic()}
    fps = float(config.frame_rate or 15)

    def report(force=False):
        now = time.monotonic()
        if force or now - state["last"] >= 0.7:
            state["last"] = now
            print("@@PROGRESS " + json.dumps({"anim": state["anim"], "video_s": round(state["frames"] / fps, 1),
                                              "tex": state["tex"], "elapsed": round(now - state["t0"])}), flush=True)

    try:
        from manim import Scene, SceneFileWriter

        def wrap_step(orig):
            def step(self, *a, **k):
                state["anim"] += 1
                report(True)
                return orig(self, *a, **k)
            return step
        Scene.play = wrap_step(Scene.play)
        Scene.wait = wrap_step(Scene.wait)

        orig_write = SceneFileWriter.write_frame
        def write_frame(self, pixels, *a, **k):
            state["frames"] += k.get("repeat", 1)
            report()
            return orig_write(self, pixels, *a, **k)
        SceneFileWriter.write_frame = write_frame

        import manim.mobject.text.tex_mobject as tm
        orig_tex = tm.tex_to_svg_file
        def tex_to_svg_file(*a, **k):
            state["tex"] += 1
            report()
            return orig_tex(*a, **k)
        tm.tex_to_svg_file = tex_to_svg_file
    except Exception:  # noqa: BLE001 - progress is optional
        pass


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("scene_file")
    p.add_argument("--media-dir", required=True)
    p.add_argument("--quality", default="low_quality")
    p.add_argument("--output-name", default="MainScene")
    a = p.parse_args()

    result = {"ok": False, "video": None, "error": None}
    try:
        from manim import config

        config.media_dir = a.media_dir
        config.quality = a.quality
        config.output_file = a.output_name
        config.progress_bar = "none"
        config.verbosity = "INFO"
        config.disable_caching = False
        config.preview = False
        import os
        if os.environ.get("MANIM_AGENT_TEX_DIR"):
            config.tex_dir = os.environ["MANIM_AGENT_TEX_DIR"]
        config.write_to_movie = True

        _install_progress_hooks(config)

        namespace = {"__name__": "scene_module"}
        with open(a.scene_file, encoding="utf-8") as f:
            source = f.read()
        exec(compile(source, a.scene_file, "exec"), namespace)

        scene = namespace["MainScene"]()
        scene.render()
        result["ok"] = True
        result["video"] = str(scene.renderer.file_writer.movie_file_path)
    except BaseException:  # noqa: BLE001 - report everything back to the agent
        tb = traceback.format_exc()
        result["error"] = tb
        print(tb, file=sys.stdout)
    sys.stdout.flush()
    print("@@RESULT " + json.dumps(result), flush=True)


if __name__ == "__main__":
    main()
