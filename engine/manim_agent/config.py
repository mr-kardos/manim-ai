"""Settings, overridable via environment variables (the Tauri app will set these)."""
import os
from pathlib import Path

MODEL = os.environ.get("MANIM_AGENT_MODEL", "claude-sonnet-5-5")
MAX_TOKENS = int(os.environ.get("MANIM_AGENT_MAX_TOKENS", "16000"))

# Agent loop limits
MAX_STEPS_PER_TURN = 12          # model calls per user message
MAX_CONSECUTIVE_FAILURES = 4     # failed renders before the agent must stop and explain

# Rendering
PREVIEW_QUALITY = "low_quality"  # 480p15, fast
# No time limit by default: a slow render is not an error, and treating it as one makes the
# model rewrite working code (wasting credits). The user can always press Stop.
PREVIEW_TIMEOUT_S = float(os.environ["MANIM_AGENT_PREVIEW_TIMEOUT"]) if os.environ.get("MANIM_AGENT_PREVIEW_TIMEOUT") else None
FINAL_TIMEOUT_S = None
FRAME_SAMPLES = (0.25, 0.5, 0.75, 1.0)  # fractions of the video sent back for visual self-check
FRAME_MAX_WIDTH = 960

PROJECTS_DIR = Path(os.environ.get("MANIM_AGENT_HOME", Path.home() / "ManimAgent")) / "projects"

# LaTeX is fragile with spaces / accented letters in paths (e.g. C:\\Users\\Krisztián\\...),
# so the desktop app points this at an ASCII-only folder.
TEX_DIR = os.environ.get("MANIM_AGENT_TEX_DIR") or None

QUALITY_ALIASES = {
    "l": "low_quality", "m": "medium_quality", "h": "high_quality",
    "p": "production_quality", "k": "fourk_quality",
}
