"""A project folder: current scene, saved versions, renders, exports and chat history.

<projects>/<name>/
    scene.py            current working code (may be broken mid-fix)
    versions/v003.py    code of every successful preview render
    renders/v003.mp4    the matching preview video
    renders/v003.json   its timeline (when each animation starts), for the manual editor
    exports/            final high-quality renders
    history.json        conversation (images stripped)
    media/              manim's working directory (cache, partial files)
"""
from __future__ import annotations

import json
import re
import shutil
from datetime import datetime
from pathlib import Path

from . import config as cfg


def slugify(text: str) -> str:
    s = re.sub(r"[^\w\- ]+", "", text, flags=re.UNICODE).strip().lower()
    s = re.sub(r"[\s_]+", "-", s)
    return s[:40] or "untitled"


class Project:
    def __init__(self, root: Path):
        self.root = root
        for sub in ("versions", "renders", "exports", "media"):
            (root / sub).mkdir(parents=True, exist_ok=True)

    # --- creation / lookup -------------------------------------------------
    @classmethod
    def create(cls, name: str, base: Path = cfg.PROJECTS_DIR) -> "Project":
        slug = slugify(name)
        root = base / slug
        n = 2
        while root.exists():
            root = base / f"{slug}-{n}"
            n += 1
        project = cls(root)
        project.title = name.strip() or "Névtelen animáció"
        return project

    # --- metadata (meta.json: title, aspect ratio, total API cost) ----------
    def _meta(self) -> dict:
        try:
            return json.loads((self.root / "meta.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}

    def _set_meta(self, **changes) -> None:
        (self.root / "meta.json").write_text(json.dumps({**self._meta(), **changes}, ensure_ascii=False),
                                             encoding="utf-8")

    @property
    def title(self) -> str:
        return self._meta().get("title") or self.root.name

    @title.setter
    def title(self, value: str) -> None:
        self._set_meta(title=value)

    @property
    def aspect(self) -> str:
        return self._meta().get("aspect") or "16:9"

    @aspect.setter
    def aspect(self, value: str) -> None:
        self._set_meta(aspect=value if value in cfg.ASPECTS else "16:9")

    @property
    def mode(self) -> str:
        return self._meta().get("mode") or "explain"

    @mode.setter
    def mode(self, value: str) -> None:
        self._set_meta(mode=value if value in cfg.MODES else "explain")

    @property
    def options(self) -> dict:
        """Start-screen choices: length, pace, theme (see config.OPTION_HINTS / THEMES)."""
        return dict(self._meta().get("options") or {})

    @options.setter
    def options(self, value: dict) -> None:
        clean = {k: str(v) for k, v in (value or {}).items() if k in cfg.OPTION_KEYS and v}
        self._set_meta(options=clean)

    @property
    def theme(self) -> str:
        t = self.options.get("theme") or "settings"
        return t if t in cfg.THEMES else "settings"

    @theme.setter
    def theme(self, value: str) -> None:
        self.options = {**self.options, "theme": value if value in cfg.THEMES else "settings"}

    @property
    def speed(self) -> float:
        """Playback speed applied at render time (2 = everything twice as fast). Manual, no model."""
        try:
            return min(4.0, max(0.25, float(self._meta().get("speed") or 1)))
        except (TypeError, ValueError):
            return 1.0

    @speed.setter
    def speed(self, value: float) -> None:
        self._set_meta(speed=min(4.0, max(0.25, float(value))))

    @property
    def cost(self) -> float:
        return float(self._meta().get("cost_usd") or 0)

    def add_cost(self, usd: float) -> float:
        total = self.cost + usd
        self._set_meta(cost_usd=round(total, 6))
        return total

    def summary(self) -> dict:
        vs = self.versions()
        stamp = max((p.stat().st_mtime for p in self.root.iterdir()), default=0)
        return {"id": self.root.name, "title": self.title, "path": str(self.root), "versions": vs,
                "aspect": self.aspect, "mode": self.mode, "cost": round(self.cost, 4),
                "options": self.options, "speed": self.speed,
                "latest_video": str(self.version_video(vs[-1])) if vs else None, "updated": stamp}

    @classmethod
    def open(cls, name_or_path: str, base: Path = cfg.PROJECTS_DIR) -> "Project":
        p = Path(name_or_path)
        root = p if p.is_dir() else base / name_or_path
        if not root.is_dir():
            raise FileNotFoundError(f"No project at {root}")
        return cls(root)

    @staticmethod
    def list_all(base: Path = cfg.PROJECTS_DIR) -> list[str]:
        if not base.exists():
            return []
        return sorted(p.name for p in base.iterdir() if p.is_dir())

    @staticmethod
    def list_summaries(base: Path = cfg.PROJECTS_DIR) -> list[dict]:
        items = [Project(base / n).summary() for n in Project.list_all(base)]
        return sorted(items, key=lambda i: i["updated"], reverse=True)

    # --- code --------------------------------------------------------------
    @property
    def scene_file(self) -> Path:
        return self.root / "scene.py"

    @property
    def media_dir(self) -> Path:
        return self.root / "media"

    def read_code(self) -> str:
        return self.scene_file.read_text(encoding="utf-8") if self.scene_file.exists() else ""

    def write_code(self, code: str) -> None:
        self.scene_file.write_text(code, encoding="utf-8")

    # --- versions ----------------------------------------------------------
    def versions(self) -> list[int]:
        return sorted(int(p.stem[1:]) for p in (self.root / "versions").glob("v*.py"))

    def save_version(self, video: Path, timeline: list | None = None) -> int:
        n = (self.versions() or [0])[-1] + 1
        shutil.copy2(self.scene_file, self.root / "versions" / f"v{n:03d}.py")
        shutil.copy2(video, self.root / "renders" / f"v{n:03d}.mp4")
        (self.root / "renders" / f"v{n:03d}.json").write_text(
            json.dumps({"timeline": timeline or []}), encoding="utf-8")
        return n

    def version_timeline(self, n: int) -> list:
        """When each play/wait of version n started in its video (written by render_child)."""
        try:
            return json.loads((self.root / "renders" / f"v{n:03d}.json").read_text(encoding="utf-8"))["timeline"]
        except (OSError, ValueError, KeyError):
            return []

    def current_version(self) -> int | None:
        """The newest version whose code is exactly the current scene.py (None if it was changed)."""
        code = self.read_code()
        for n in reversed(self.versions()):
            if (self.root / "versions" / f"v{n:03d}.py").read_text(encoding="utf-8") == code:
                return n
        return None

    def version_video(self, n: int) -> Path:
        return self.root / "renders" / f"v{n:03d}.mp4"

    def restore_version(self, n: int) -> None:
        src = self.root / "versions" / f"v{n:03d}.py"
        if not src.exists():
            raise FileNotFoundError(f"Version {n} does not exist")
        shutil.copy2(src, self.scene_file)

    def export_path(self, quality: str) -> str:
        stamp = datetime.now().strftime("%Y%m%d-%H%M%S")
        return f"{self.root.name}-{quality.split('_')[0]}-{stamp}"

    # --- history -----------------------------------------------------------
    def load_history(self) -> list[dict]:
        f = self.root / "history.json"
        return json.loads(f.read_text(encoding="utf-8")) if f.exists() else []

    def save_history(self, messages: list[dict]) -> None:
        (self.root / "history.json").write_text(
            json.dumps(strip_images(messages), ensure_ascii=False, indent=1), encoding="utf-8")


def strip_images(messages: list[dict]) -> list[dict]:
    """Copy of the conversation with image blocks replaced by a short text note."""
    out = []
    for m in messages:
        content = m["content"]
        if isinstance(content, list):
            content = [_strip_block(b) for b in content]
        out.append({**m, "content": content})
    return out


def _strip_block(block: dict) -> dict:
    if block.get("type") == "image":
        return {"type": "text", "text": "[preview frame omitted]"}
    if block.get("type") == "tool_result" and isinstance(block.get("content"), list):
        return {**block, "content": [_strip_block(b) for b in block["content"]]}
    return block
