"""Terminal interface for testing the agent before the desktop app exists.

    manim-agent                      start a new project (asks for the topic)
    manim-agent --open NAME          continue an existing project
    manim-agent --list               list projects
"""
from __future__ import annotations

import argparse
import os
import subprocess
import sys

from . import config as cfg
from .agent import Agent
from .project import Project

HELP = """Commands:
  /final [l|m|h|p|k]  final render (default h = 1080p60)
  /versions           list saved versions
  /revert N           go back to version N
  /play [N]           open the latest (or Nth) preview in your video player
  /code               print the current code
  /help, /quit"""


def open_in_player(path: str) -> None:
    if sys.platform == "win32":
        os.startfile(path)  # type: ignore[attr-defined]
    elif sys.platform == "darwin":
        subprocess.Popen(["open", path])
    else:
        subprocess.Popen(["xdg-open", path])


def make_emitter(auto_play: bool):
    state = {"in_text": False}

    def emit(ev: dict) -> None:
        t = ev["type"]
        if t == "text_delta":
            if not state["in_text"]:
                print("\nClaude: ", end="")
                state["in_text"] = True
            print(ev["text"], end="", flush=True)
            return
        if state["in_text"]:
            print()
            state["in_text"] = False
        if t == "tool_start":
            print(f"  ✎ {'writing' if ev['name'] == 'write_scene' else 'editing'} scene…")
        elif t == "render_start":
            print(f"  ⏳ rendering ({ev['quality'].replace('_', ' ')})…")
        elif t == "render_failed":
            print(f"  ✗ render failed: {ev['error'][:150]}")
        elif t == "render_done":
            print(f"  ✓ v{ev['version']} ready: {ev['duration']} s video, rendered in {ev['seconds']} s")
            print(f"    {ev['video']}")
            if auto_play:
                open_in_player(ev["video"])
        elif t == "export_done":
            print(f"  ✓ final video: {ev['video']} ({ev['seconds']} s)")
            open_in_player(ev["video"])
        elif t == "reverted":
            print(f"  ↺ reverted to v{ev['version']}")
        elif t == "error":
            print(f"  ! {ev['message']}")
        elif t == "turn_done":
            print()
    return emit


def main() -> None:
    ap = argparse.ArgumentParser(prog="manim-agent")
    ap.add_argument("--open", metavar="NAME")
    ap.add_argument("--list", action="store_true")
    ap.add_argument("--no-play", action="store_true", help="don't open previews automatically")
    args = ap.parse_args()

    if args.list:
        print("\n".join(Project.list_all()) or "(no projects yet)")
        return
    if not os.environ.get("ANTHROPIC_API_KEY"):
        sys.exit("Set the ANTHROPIC_API_KEY environment variable first.")

    emit = make_emitter(auto_play=not args.no_play)
    if args.open:
        project = Project.open(args.open)
        first = None
    else:
        first = input("What should the animation be about? (topic, instructions or script)\n> ").strip()
        if not first:
            return
        project = Project.create(first[:60])
    print(f"Project folder: {project.root}\nModel: {cfg.MODEL}\n{HELP}\n")

    agent = Agent(project, emit)
    if first:
        agent.send(first)

    while True:
        try:
            line = input("You: ").strip()
        except (EOFError, KeyboardInterrupt):
            print()
            break
        if not line:
            continue
        if not line.startswith("/"):
            agent.send(line)
            continue
        cmd, *rest = line.split()
        if cmd in ("/quit", "/exit"):
            break
        elif cmd == "/help":
            print(HELP)
        elif cmd == "/final":
            agent.export(rest[0] if rest else "h")
        elif cmd == "/versions":
            print(", ".join(f"v{n}" for n in project.versions()) or "(none yet)")
        elif cmd == "/revert" and rest:
            try:
                agent.revert(int(rest[0].lstrip("v")))
            except (ValueError, FileNotFoundError) as e:
                print(f"  ! {e}")
        elif cmd == "/play":
            vs = project.versions()
            n = int(rest[0].lstrip("v")) if rest else (vs[-1] if vs else None)
            if n:
                open_in_player(str(project.version_video(n)))
        elif cmd == "/code":
            print(project.read_code() or "(no code yet)")
        else:
            print(HELP)


if __name__ == "__main__":
    main()
