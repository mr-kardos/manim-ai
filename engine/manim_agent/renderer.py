"""Render a scene file in a child process and sample frames for visual checks."""
from __future__ import annotations

import base64
import io
import json
import os
import subprocess
import sys
import threading
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Callable

from . import config as cfg

LogFn = Callable[[str], None]


@dataclass
class RenderResult:
    ok: bool
    video: Path | None = None
    error: str | None = None
    log_tail: list[str] = field(default_factory=list)
    seconds: float = 0.0
    timeline: list[dict] = field(default_factory=list)
    sections: list[dict] = field(default_factory=list)
    layout: list[str] = field(default_factory=list)   # render_child.LayoutCheck findings

    def error_report(self, max_lines: int = 60) -> str:
        """Compact error text for the model: the traceback plus relevant log lines."""
        parts = []
        latex_lines = [l for l in self.log_tail if "LaTeX" in l or l.lstrip().startswith("!") or "tex" in l.lower()]
        if latex_lines:
            parts.append("Relevant log lines:\n" + "\n".join(latex_lines[-15:]))
        if self.error:
            lines = self.error.strip().splitlines()
            parts.append("Traceback (tail):\n" + "\n".join(lines[-max_lines:]))
        elif self.log_tail:
            parts.append("Log tail:\n" + "\n".join(self.log_tail[-max_lines:]))
        return "\n\n".join(parts) or "Render failed with no output."


def _child_env() -> dict[str, str]:
    """Environment for the render process, without secrets."""
    env = {k: v for k, v in os.environ.items()
           if "KEY" not in k.upper() and "TOKEN" not in k.upper() and "SECRET" not in k.upper()}
    env["PYTHONIOENCODING"] = "utf-8"
    env["NO_COLOR"] = "1"
    env["TERM"] = "dumb"
    env["COLUMNS"] = "200"
    # make sure the child can import this package even when run from source
    pkg_root = str(Path(__file__).resolve().parent.parent)
    env["PYTHONPATH"] = pkg_root + os.pathsep + env.get("PYTHONPATH", "")
    return env


def render(scene_file: Path, media_dir: Path, quality: str = cfg.PREVIEW_QUALITY,
           timeout: float | None = cfg.PREVIEW_TIMEOUT_S, output_name: str = "MainScene",
           aspect: str = "16:9", style: dict | None = None, speed: float = 1.0,
           plan: dict | None = None,
           on_log: LogFn | None = None,
           on_progress: Callable[[dict], None] | None = None,
           on_start: Callable[[subprocess.Popen], None] | None = None) -> RenderResult:
    cmd = [sys.executable, "-m", "manim_agent.render_child", str(scene_file),
           "--media-dir", str(media_dir), "--quality", quality, "--output-name", output_name,
           "--aspect", aspect, "--speed", f"{speed:g}"]
    env = _child_env()
    if style is not None:   # the project's style (theme applied); otherwise the child reads style.json
        env["MANIM_AGENT_STYLE"] = json.dumps(style, ensure_ascii=False)
    if plan:   # per-scene speeds and pauses (render_child.read_plan)
        env["MANIM_AGENT_PLAN"] = json.dumps({"speeds": plan.get("speeds") or {}, "pauses": plan.get("pauses") or {}})
    start = time.monotonic()
    proc = subprocess.Popen(
        # stdin=DEVNULL is essential on Windows: inheriting the engine's stdin pipe (which the
        # engine is blocked reading) freezes the child at Python startup until the next command.
        cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
        encoding="utf-8", errors="replace", env=env,
        cwd=str(scene_file.parent),
        **({"creationflags": subprocess.CREATE_NO_WINDOW} if os.name == "nt" else {}),
    )

    if on_start:
        on_start(proc)
    timed_out = threading.Event()

    def _kill_after_timeout():
        try:
            proc.wait(timeout=timeout)
        except subprocess.TimeoutExpired:
            timed_out.set()
            proc.kill()

    if timeout:   # None = no limit: the user can still press Stop
        threading.Thread(target=_kill_after_timeout, daemon=True).start()

    log: list[str] = []
    payload = None
    assert proc.stdout is not None
    for raw in proc.stdout:
        line = raw.rstrip("\n")
        if line.startswith("@@PROGRESS "):
            if on_progress:
                try:
                    on_progress(json.loads(line[len("@@PROGRESS "):]))
                except json.JSONDecodeError:
                    pass
            continue
        if line.startswith("@@RESULT "):
            try:
                payload = json.loads(line[len("@@RESULT "):])
            except json.JSONDecodeError:
                pass
            continue
        log.append(line)
        if len(log) > 400:
            del log[:100]
        if on_log:
            on_log(line)
    proc.wait()
    elapsed = time.monotonic() - start

    if timed_out.is_set():
        return RenderResult(False, error=f"Render timed out after {timeout:.0f} s. "
                            "Simplify the scene (fewer objects, lower 3D resolution, shorter run_time).",
                            log_tail=log[-80:], seconds=elapsed)
    if proc.returncode and proc.returncode < 0 and not payload:
        return RenderResult(False, error="Render stopped.", log_tail=log[-80:], seconds=elapsed)
    if payload and payload.get("ok") and payload.get("video") and Path(payload["video"]).exists():
        return RenderResult(True, video=Path(payload["video"]), log_tail=log[-80:], seconds=elapsed,
                            timeline=payload.get("timeline") or [], sections=payload.get("sections") or [],
                            layout=payload.get("layout") or [])
    err = (payload or {}).get("error") or f"Render process exited with code {proc.returncode}."
    return RenderResult(False, error=err, log_tail=log[-80:], seconds=elapsed)


@dataclass
class Frame:
    time_s: float
    png_b64: str


def sample_frames(video: Path, fractions=cfg.FRAME_SAMPLES, max_width: int = cfg.FRAME_MAX_WIDTH,
                  times: list[float] | None = None) -> tuple[list[Frame], float]:
    """Decode the video and return PNG frames plus its duration. With `times` (seconds, e.g. the
    end of every scene, when the most is on screen) those moments are picked, otherwise the given
    fractions of the length."""
    import av  # bundled with manim

    with av.open(str(video)) as container:
        stream = container.streams.video[0]
        frames = []
        for f in container.decode(stream):
            frames.append((float(f.time or 0.0), f.to_image()))
    if not frames:
        return [], 0.0
    duration = frames[-1][0]
    if times:
        wanted = [min(len(frames) - 1, max(0, next((i for i, (t, _) in enumerate(frames) if t >= x), len(frames) - 1)))
                  for x in times]
    else:
        wanted = [min(len(frames) - 1, max(0, round(frac * (len(frames) - 1)))) for frac in fractions]
    if len(wanted) > 4:
        max_width = min(max_width, 800)   # more frames, a bit smaller each (image tokens)
    picked, seen = [], set()
    for idx in wanted:
        if idx in seen:
            continue
        seen.add(idx)
        t, img = frames[idx]
        if img.width > max_width:
            img = img.resize((max_width, round(img.height * max_width / img.width)))
        buf = io.BytesIO()
        img.save(buf, format="PNG", optimize=True)
        picked.append(Frame(t, base64.b64encode(buf.getvalue()).decode()))
    return picked, duration


def review_times(sections: list[dict], duration_hint: float | None = None, limit: int = 8) -> list[float]:
    """Moments worth reviewing: the end of every scene (before its pause), where the most is on
    screen, plus the very end. At most `limit`, spread evenly when there are more scenes."""
    ends = [s["start"] + s["duration"] - 0.05 for s in sections if s.get("duration", 0) > 0.1]
    if not ends:
        return []
    if len(ends) > limit:
        step = len(ends) / limit
        ends = [ends[min(len(ends) - 1, round(i * step + step - 1))] for i in range(limit)]
    return ends
