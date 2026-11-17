"""Runs in a separate process: renders MainScene from a scene file.

Prints plain-text tracebacks (line numbers point into the scene file) and a
final machine-readable line:  @@RESULT {"ok": ..., "video": ..., "error": ...}
"""
import argparse
import json
import sys
import traceback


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
