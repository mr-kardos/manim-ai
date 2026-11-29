"""A project folder: current scene, saved versions, renders, exports and chat history.
Folder names are Hungarian (the user browses them); the code uses the English keys of DIRS.

Projektek/<name>/
    scene.py                  current working code (may be broken mid-fix)
    Változatok/v003.py        code of every successful preview render        (key "versions")
    Előnézetek/v003.mp4       the matching preview video                     (key "renders")
    Előnézetek/v003.json      its timeline and scenes, for the editors
    Hangok/                   narration files added on the scene timeline    (key "audio")
    Fedővideók/               overlay track videos                           (key "overlay")
    Exportált videók/         final high-quality renders                     (key "exports")
    history.json              conversation (images stripped)
    Gyorsítótár/              manim's working directory (cache, partial files) (key "media")

Folders made by older versions (English names, "projects") are renamed on first use.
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


DIRS = {"versions": "Változatok", "renders": "Előnézetek", "exports": "Exportált videók",
        "media": "Gyorsítótár", "audio": "Hangok", "overlay": "Fedővideók"}


def _migrate_dir(old: Path, new: Path) -> None:
    """Renames a folder made by an older version to its Hungarian name (keeps the old one on failure)."""
    try:
        if old.is_dir() and not new.exists():
            old.rename(new)
    except OSError:
        pass


def ensure_base(base: Path) -> Path:
    """The projects folder; renames the old "projects" folder next to it to "Projektek"."""
    _migrate_dir(base.parent / "projects", base)
    return base


class Project:
    def __init__(self, root: Path):
        self.root = root
        root.mkdir(parents=True, exist_ok=True)
        for key, name in DIRS.items():
            _migrate_dir(root / key, root / name)
        for key in ("versions", "renders", "exports", "media", "audio"):
            self.dir(key).mkdir(parents=True, exist_ok=True)

    def dir(self, key: str) -> Path:
        """A project subfolder by its English key (see DIRS)."""
        return self.root / DIRS[key]

    # --- creation / lookup -------------------------------------------------
    @classmethod
    def create(cls, name: str, base: Path = cfg.PROJECTS_DIR) -> "Project":
        slug = slugify(name)
        ensure_base(base)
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
    def colors(self) -> dict | None:
        """The project's own colours (palette editor), on top of the theme. None = theme colours."""
        return cfg.clean_colors(self._meta().get("colors"))

    @colors.setter
    def colors(self, value: dict | None) -> None:
        self._set_meta(colors=cfg.clean_colors(value))

    @property
    def plan(self) -> dict:
        """Scene timeline edits applied at render time: per-scene speed, pauses after scenes,
        and the narration audio clips. See render_child (speeds/pauses) and audio.py (clips)."""
        return clean_plan(self._meta().get("plan"))

    @plan.setter
    def plan(self, value: dict | None) -> None:
        self._set_meta(plan=clean_plan(value))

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
    def pinned(self) -> bool:
        """Kept at the top of the project list."""
        return bool(self._meta().get("pinned"))

    @pinned.setter
    def pinned(self, value: bool) -> None:
        self._set_meta(pinned=bool(value))

    def delete(self) -> None:
        """Deletes the whole project folder for good (the UI asks first). Retries briefly: on Windows
        the preview video can stay open in the window for a moment after it was unloaded."""
        import os
        import stat
        import time

        def make_writable(func, path, _exc):
            os.chmod(path, stat.S_IWRITE)
            func(path)

        for attempt in range(6):
            try:
                shutil.rmtree(self.root, onerror=make_writable)
                return
            except FileNotFoundError:
                return
            except OSError:
                if attempt == 5:
                    raise
                time.sleep(0.4)

    @property
    def cost(self) -> float:
        return float(self._meta().get("cost_usd") or 0)

    def add_cost(self, usd: float) -> float:
        total = self.cost + usd
        self._set_meta(cost_usd=round(total, 6))
        return total

    def exports_list(self) -> list[dict]:
        """Previously exported final videos in exports/, newest first."""
        exp_dir = self.dir("exports")
        if not exp_dir.exists():
            return []
        items = []
        for p in exp_dir.glob("*.mp4"):
            try:
                st = p.stat()
                items.append({"name": p.name, "path": str(p), "size": st.st_size, "mtime": st.st_mtime})
            except OSError:
                continue
        items.sort(key=lambda x: x["mtime"], reverse=True)
        return items

    def duplicate(self, new_title: str | None = None) -> "Project":
        """Creates an independent copy of this project (scene, versions, renders, audio, overlays, history)."""
        title = (new_title or f"{self.title} (másolat)").strip()
        copy_proj = Project.create(title, base=self.root.parent)
        meta = dict(self._meta())
        meta["title"] = title
        meta["pinned"] = False
        meta["cost_usd"] = 0.0
        (copy_proj.root / "meta.json").write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
        for fname in ("scene.py", "history.json"):
            src = self.root / fname
            if src.is_file():
                shutil.copy2(src, copy_proj.root / fname)
        for sub in ("versions", "renders", "audio", "overlay"):
            src_dir = self.dir(sub)
            if src_dir.is_dir():
                dst_dir = copy_proj.dir(sub)
                dst_dir.mkdir(parents=True, exist_ok=True)
                for item in src_dir.iterdir():
                    if item.is_file():
                        shutil.copy2(item, dst_dir / item.name)
        return copy_proj

    def summary(self) -> dict:
        vs = self.versions()
        stamp = max((p.stat().st_mtime for p in self.root.iterdir()), default=0)
        return {"id": self.root.name, "title": self.title, "path": str(self.root), "versions": vs,
                "aspect": self.aspect, "mode": self.mode, "cost": round(self.cost, 4),
                "options": self.options, "speed": self.speed, "colors": self.colors, "plan": self.plan,
                "pinned": self.pinned, "exports": self.exports_list(), "renders_dir": str(self.dir("renders")),
                "latest_video": str(self.version_video(vs[-1])) if vs else None, "updated": stamp}

    @classmethod
    def open(cls, name_or_path: str, base: Path = cfg.PROJECTS_DIR) -> "Project":
        p = Path(name_or_path)
        root = p if p.is_dir() else ensure_base(base) / name_or_path
        if not root.is_dir() and p.parent.name == "projects":      # path saved by an older version
            root = ensure_base(p.parent.parent / base.name) / p.name
        if not root.is_dir():
            raise FileNotFoundError(f"No project at {root}")
        return cls(root)

    @staticmethod
    def list_all(base: Path = cfg.PROJECTS_DIR) -> list[str]:
        if not ensure_base(base).exists():
            return []
        return sorted(p.name for p in base.iterdir() if p.is_dir())

    @staticmethod
    def list_summaries(base: Path = cfg.PROJECTS_DIR) -> list[dict]:
        items = [Project(base / n).summary() for n in Project.list_all(base)]
        return sorted(items, key=lambda i: (i["pinned"], i["updated"]), reverse=True)   # pinned first

    # --- code --------------------------------------------------------------
    @property
    def scene_file(self) -> Path:
        return self.root / "scene.py"

    @property
    def media_dir(self) -> Path:
        return self.dir("media")

    def read_code(self) -> str:
        return self.scene_file.read_text(encoding="utf-8") if self.scene_file.exists() else ""

    def write_code(self, code: str) -> None:
        self.scene_file.write_text(code, encoding="utf-8")

    # --- versions ----------------------------------------------------------
    def versions(self) -> list[int]:
        return sorted(int(p.stem[1:]) for p in (self.dir("versions")).glob("v*.py"))

    def save_version(self, video: Path, timeline: list | None = None, sections: list | None = None) -> int:
        n = (self.versions() or [0])[-1] + 1
        shutil.copy2(self.scene_file, self.dir("versions") / f"v{n:03d}.py")
        shutil.copy2(video, self.dir("renders") / f"v{n:03d}.mp4")
        (self.dir("renders") / f"v{n:03d}.json").write_text(
            json.dumps({"timeline": timeline or [], "sections": sections or []}), encoding="utf-8")
        return n

    def _render_info(self, n: int) -> dict:
        try:
            return json.loads((self.dir("renders") / f"v{n:03d}.json").read_text(encoding="utf-8"))
        except (OSError, ValueError):
            return {}

    def version_timeline(self, n: int) -> list:
        """When each play/wait of version n started in its video (written by render_child)."""
        return self._render_info(n).get("timeline") or []

    def version_sections(self, n: int) -> list:
        """The scenes of version n's video: [{index, name, start, duration, speed, pause}]."""
        return self._render_info(n).get("sections") or []

    # --- narration audio -------------------------------------------------------
    @property
    def audio_dir(self) -> Path:
        return self.dir("audio")

    @property
    def overlay_dir(self) -> Path:
        """Videos of the overlay track (e.g. a green-screen speaker)."""
        return self.dir("overlay")

    def clip_path(self, clip: dict) -> Path:
        """File of an audio clip: its own file in Hangok/, or the sound of an overlay video."""
        return (self.overlay_dir if clip.get("src") == "overlay" else self.audio_dir) / clip["file"]

    def current_version(self) -> int | None:
        """The newest version whose code is exactly the current scene.py (None if it was changed)."""
        code = self.read_code()
        for n in reversed(self.versions()):
            if (self.dir("versions") / f"v{n:03d}.py").read_text(encoding="utf-8") == code:
                return n
        return None

    def version_video(self, n: int) -> Path:
        return self.dir("renders") / f"v{n:03d}.mp4"

    def restore_version(self, n: int) -> None:
        src = self.dir("versions") / f"v{n:03d}.py"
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


def _num(v, lo, hi, default):
    try:
        x = float(v if v is not None else default)
    except (TypeError, ValueError):
        x = default
    return round(min(hi, max(lo, x if x == x else default)), 4)


def _placement(c: dict) -> dict:
    """Where an item sits on the timeline: scene + offset, crop (trim_start, length; 0 = to the end)."""
    return {"scene": max(0, int(c.get("scene") or 0)), "offset": round(max(0.0, float(c.get("offset") or 0)), 3),
            "duration": round(max(0.0, float(c.get("duration") or 0)), 3),
            "trim_start": round(max(0.0, float(c.get("trim_start") or 0)), 3),
            "length": round(max(0.0, float(c.get("length") or 0)), 3)}


def clean_plan(plan) -> dict:
    """{"speeds": {"<scene index>": x}, "pauses": {"<scene index>": seconds after it},
        "clips": [{"id", "file", "name", "scene", "offset", "duration", "gain", "trim_start", "length",
                   "src" ("overlay": the sound of an overlay video), "link" (id of that overlay)}],
        "overlays": [{"id", "file", "name", "scene", "offset", "duration", "trim_start", "length", "link",
                      "x", "y" (centre, 0-1 of the frame), "w" (width, 0-1 of the frame width),
                      "key" (chroma key on), "key_color", "key_tol" (0-1)}]}"""
    plan = plan if isinstance(plan, dict) else {}

    def nums(d, lo, hi, skip):
        out = {}
        for k, v in (d or {}).items() if isinstance(d, dict) else []:
            try:
                i, x = int(k), float(v)
            except (TypeError, ValueError):
                continue
            if i >= 0 and x == x and abs(x - skip) > 1e-6:
                out[str(i)] = round(min(hi, max(lo, x)), 3)
        return out

    clips = []
    for c in plan.get("clips") or []:
        if not isinstance(c, dict) or not isinstance(c.get("file"), str):
            continue
        name = Path(c["file"]).name   # only files inside the project's audio / overlay folder
        try:
            clip = {"id": str(c.get("id") or name)[:80], "file": name, "name": str(c.get("name") or name)[:120],
                    **_placement(c), "gain": _num(c.get("gain"), 0.0, 4.0, 1.0)}
        except (TypeError, ValueError):
            continue
        if c.get("src") == "overlay":
            clip["src"] = "overlay"
        if c.get("link"):
            clip["link"] = str(c["link"])[:80]
        clips.append(clip)

    overlays = []
    for o in plan.get("overlays") or []:
        if not isinstance(o, dict) or not isinstance(o.get("file"), str):
            continue
        name = Path(o["file"]).name
        color = str(o.get("key_color") or "#00FF00")
        if not (len(color) == 7 and color.startswith("#")):
            color = "#00FF00"
        try:
            ov = {"id": str(o.get("id") or name)[:80], "file": name, "name": str(o.get("name") or name)[:120],
                  **_placement(o), "x": _num(o.get("x"), -0.5, 1.5, 0.82), "y": _num(o.get("y"), -0.5, 1.5, 0.72),
                  "w": _num(o.get("w"), 0.05, 1.0, 0.3), "key": bool(o.get("key", False)),
                  "key_color": color.upper(), "key_tol": _num(o.get("key_tol"), 0.0, 1.0, 0.35)}
        except (TypeError, ValueError):
            continue
        if o.get("link"):
            ov["link"] = str(o["link"])[:80]
        overlays.append(ov)
    return {"speeds": nums(plan.get("speeds"), 0.25, 4.0, 1.0),
            "pauses": nums(plan.get("pauses"), 0.0, 60.0, 0.0), "clips": clips[:100], "overlays": overlays[:30]}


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
