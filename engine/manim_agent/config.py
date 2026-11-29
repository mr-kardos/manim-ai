"""Settings, overridable via environment variables (the Tauri app will set these)."""
import os
from pathlib import Path

MODEL = os.environ.get("MANIM_AGENT_MODEL", "claude-sonnet-5-5")
# room for thinking plus a whole scene: a reply cut off by the limit wastes a paid round
MAX_TOKENS = int(os.environ.get("MANIM_AGENT_MAX_TOKENS", "32000"))

# Agent loop limits
MAX_STEPS_PER_TURN = 12          # model calls per user message
MAX_LAYOUT_NUDGES = 2           # times the agent is sent back to fix layout problems it left
MAX_CONSECUTIVE_FAILURES = 4     # failed renders before the agent must stop and explain

# Rendering
PREVIEW_QUALITY = "low_quality"  # 480p15, fast
# No time limit by default: a slow render is not an error, and treating it as one makes the
# model rewrite working code (wasting credits). The user can always press Stop.
PREVIEW_TIMEOUT_S = float(os.environ["MANIM_AGENT_PREVIEW_TIMEOUT"]) if os.environ.get("MANIM_AGENT_PREVIEW_TIMEOUT") else None
FINAL_TIMEOUT_S = None
FRAME_SAMPLES = (0.25, 0.5, 0.75, 1.0)  # fractions of the video sent back for visual self-check
FRAME_MAX_WIDTH = 960
# Thinking effort for every model call. Higher effort plans layout and timing before writing code,
# which saves whole render rounds (each one re-reads the conversation and preview frames).
EFFORT = os.environ.get("MANIM_AGENT_EFFORT", "high")

PROJECTS_DIR = Path(os.environ.get("MANIM_AGENT_HOME", Path.home() / "ManimAgent")) / "Projektek"

# LaTeX is fragile with spaces / accented letters in paths (e.g. C:\\Users\\Krisztián\\...),
# so the desktop app points this at an ASCII-only folder.
TEX_DIR = os.environ.get("MANIM_AGENT_TEX_DIR") or None

QUALITY_ALIASES = {
    "l": "low_quality", "m": "medium_quality", "h": "high_quality",
    "p": "production_quality", "k": "fourk_quality",
}

# --- API prices (USD per million tokens), from https://platform.claude.com/docs/en/about-claude/pricing
# Update here if Anthropic changes them. Cache writes are the 5-minute kind the agent uses.
PRICES = {
    "claude-sonnet-5-5": {"input": 2.00, "output": 10.00, "cache_write": 2.50, "cache_read": 0.10},
    "claude-opus-5-5": {"input": 4.00, "output": 20.00, "cache_write": 5.00, "cache_read": 0.20},
}


def cost_usd(model: str, usage) -> float | None:
    """Exact cost of one API call from its `usage` block, or None for a model without known prices."""
    p = PRICES.get(model)
    if not p:
        return None
    get = lambda name: getattr(usage, name, None) or 0  # noqa: E731
    return (get("input_tokens") * p["input"] + get("output_tokens") * p["output"]
            + get("cache_creation_input_tokens") * p["cache_write"]
            + get("cache_read_input_tokens") * p["cache_read"]) / 1_000_000


# --- Canvas: the short side is always 8 Manim units and the quality's pixel height.
ASPECTS = {
    "16:9": (16, 9, "16:9 fekvő (YouTube, prezentáció)"),
    "9:16": (9, 16, "9:16 álló (Shorts, Reels, TikTok)"),
    "1:1": (1, 1, "1:1 négyzet (Instagram)"),
    "4:3": (4, 3, "4:3 (régi kivetítők)"),
}


def canvas(aspect: str, short_px: int) -> dict:
    w, h, _ = ASPECTS.get(aspect, ASPECTS["16:9"])
    even = lambda x: int(round(x / 2)) * 2  # noqa: E731 - video encoders need even sizes
    if w >= h:
        return {"pixel_width": even(short_px * w / h), "pixel_height": even(short_px),
                "frame_width": 8.0 * w / h, "frame_height": 8.0}
    return {"pixel_width": even(short_px), "pixel_height": even(short_px * h / w),
            "frame_width": 8.0, "frame_height": 8.0 * h / w}


# --- Style chosen by the user in Settings (stored next to the projects folder)
DEFAULT_STYLE = {
    "text_font": "TeX Gyre Bonum",    # any installed font family; "" = Manim's default
    "math_font": "bonum",             # "bonum" = XeLaTeX + TeX Gyre Bonum Math, "default" = Computer Modern
    "background": "#000000",
    "text_color": "#FFFFFF",
    "palette": ["#58C4DD", "#F7D96F", "#FC6255"],   # main, secondary, highlight
    "notation": "",                   # free text rules, e.g. "decimal comma", "vectors in bold"
}


def style_path() -> Path:
    return PROJECTS_DIR.parent / "style.json"


def load_style() -> dict:
    import json
    try:
        stored = json.loads(style_path().read_text(encoding="utf-8"))
        if "math_font" not in stored and not stored.get("text_font"):
            stored.pop("text_font", None)   # saved before Bonum became the default: take the new default
        return {**DEFAULT_STYLE, **stored}
    except (OSError, ValueError):
        return dict(DEFAULT_STYLE)


def save_style(style: dict) -> dict:
    import json
    clean = {k: style.get(k, v) for k, v in DEFAULT_STYLE.items()}
    style_path().parent.mkdir(parents=True, exist_ok=True)
    style_path().write_text(json.dumps(clean, ensure_ascii=False, indent=1), encoding="utf-8")
    return clean


# --- Safe lanes for vertical (9:16) videos: TikTok / Reels / Shorts draw their UI over these
# parts of the frame (caption and sound at the bottom, a thin tab bar at the top), as fractions of
# the frame height. Content must stay out of them. The right side is left free on purpose.
SAFE_LANES = {"9:16": {"top": 0.025, "bottom": 0.16}}

MODES = {
    "explain": ("Full explanation: a title, short on-screen captions that explain each step, and a "
                "conclusion at the end. Pace it so viewers can read every caption."),
    "clean": ("Animation only: NO titles, captions, explanatory sentences or conclusions on screen. "
              "Show only what belongs to the mathematics itself: the figures, formulas, and labels of "
              "points, axes, angles and quantities. The video will be narrated or explained separately."),
}


# --- Per-project choices made on the start screen -----------------------------------------
# Colour themes: override the background, text colour and palette of the global style for one
# project. "settings" keeps the style from Settings. The UI shows the same values (src/main.js).
THEMES = {
    "settings": None,
    "dark": {"background": "#000000", "text_color": "#FFFFFF", "palette": ["#58C4DD", "#F7D96F", "#FC6255"]},
    "board": {"background": "#1F3A2E", "text_color": "#F2F2EC", "palette": ["#9CDCEB", "#F7D96F", "#FF8080"]},
    "light": {"background": "#FFFFFF", "text_color": "#1A1E26", "palette": ["#236B8E", "#C78D46", "#CF5044"]},
    "paper": {"background": "#F5F0E6", "text_color": "#2B2B2B", "palette": ["#236B8E", "#699C52", "#CF5044"]},
}

# Hints for the model (English, like the rest of the prompt). Missing / "auto" = no instruction.
# (The audience is fixed: 12th graders preparing for the érettségi; see prompts/system_prompt.md.)
OPTION_HINTS = {
    "length": {
        "tiny": "Target video length: about 10-20 seconds. One single idea, no intro or recap.",
        "short": "Target video length: about 30-45 seconds.",
        "medium": "Target video length: about 1-2 minutes.",
        "long": "Target video length: about 3-5 minutes; structure it into clear sections.",
    },
    "pace": {
        "calm": "Pace: calm. Leave 2-3 s pauses after each step so viewers can follow and read.",
        "fast": "Pace: brisk, social-media style. Short pauses and quick transitions, but text must stay readable.",
    },
}
OPTION_KEYS = tuple(OPTION_HINTS) + ("theme",)


def clean_colors(colors) -> dict | None:
    """A project's own colours ({background, text_color, palette}), validated; None = not set."""
    import re
    if not isinstance(colors, dict):
        return None
    ok = lambda c: isinstance(c, str) and re.fullmatch(r"#[0-9a-fA-F]{6}", c)  # noqa: E731
    out = {k: colors[k].upper() for k in ("background", "text_color") if ok(colors.get(k))}
    pal = [c.upper() for c in (colors.get("palette") or []) if ok(c)][:8]
    if pal:
        out["palette"] = pal
    return out or None


def project_style(theme: str | None, colors: dict | None = None) -> dict:
    """The global style with the project's colour theme and its own colours applied."""
    style = load_style()
    override = THEMES.get(theme or "settings")
    if override:
        style = {**style, **override}
    own = clean_colors(colors)
    return {**style, **own} if own else style
