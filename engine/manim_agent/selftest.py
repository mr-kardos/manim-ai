"""Render a tiny scene with text and a formula to prove the installation works.

python -m manim_agent.selftest --dir <folder>   ->   {"type": "result", "ok": ..., "error": ..., "video": ...}
"""
import argparse
import json
import shutil
from pathlib import Path

from .renderer import render

SCENE = '''from manim import *

class MainScene(Scene):
    def construct(self):
        t = Text("Működik!", font_size=48).to_edge(UP)
        f = MathTex(r"e^{i\\pi} + 1 = 0", font_size=72)
        self.play(Write(t), Write(f), run_time=0.5)
'''


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dir", required=True)
    d = Path(ap.parse_args().dir)
    d.mkdir(parents=True, exist_ok=True)
    scene = d / "scene.py"
    scene.write_text(SCENE, encoding="utf-8")
    res = render(scene, d / "media", timeout=600)
    used = f"latex: {shutil.which('latex')}\ndvisvgm: {shutil.which('dvisvgm')}\n\n"
    print(json.dumps({"type": "result", "ok": res.ok, "video": str(res.video) if res.video else None,
                      "error": None if res.ok else used + res.error_report(25)}, ensure_ascii=False), flush=True)


if __name__ == "__main__":
    main()
