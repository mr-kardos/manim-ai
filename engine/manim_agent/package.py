"""Shareable project files (.manimai): a zip of everything needed to keep editing a project on
another machine – scene, versions with their preview renders and timelines, narration audio,
overlay videos, chat history and settings. Manim's cache (media/) and final exports are left out,
they can be re-created.

    manimai.json        format marker: {"format": 1, "app_version": ..., "title": ...}
    meta.json, scene.py, history.json
    versions/ renders/ audio/ overlay/

Inside the zip the folders keep their English keys (format 1, readable by older versions);
on disk they are the Hungarian names of project.DIRS.
"""
from __future__ import annotations

import json
import zipfile
from pathlib import Path, PurePosixPath

from . import config as cfg
from ._version import APP_VERSION
from .project import DIRS as PROJECT_DIRS, Project

FORMAT = 1
EXT = ".manimai"
MANIFEST = "manimai.json"
FILES = ("meta.json", "scene.py", "history.json")
DIRS = ("versions", "renders", "audio", "overlay")


def export_project(project: Project, dest: str | Path) -> Path:
    dest = Path(dest)
    if dest.suffix.lower() != EXT:
        dest = dest.with_name(dest.name + EXT)
    tmp = dest.with_name(dest.name + ".part")
    root = project.root
    with zipfile.ZipFile(tmp, "w", zipfile.ZIP_DEFLATED, compresslevel=6) as z:
        z.writestr(MANIFEST, json.dumps({"format": FORMAT, "app_version": APP_VERSION,
                                         "title": project.title}, ensure_ascii=False))
        for name in FILES:
            if (root / name).is_file():
                z.write(root / name, name)
        for sub in DIRS:
            d = project.dir(sub)
            if not d.is_dir():
                continue
            for f in sorted(d.iterdir()):
                if f.is_file():
                    # videos are already compressed: store them as they are (much faster)
                    kind = zipfile.ZIP_STORED if f.suffix.lower() in (".mp4", ".mov", ".webm", ".mkv", ".m4v",
                                                                     ".mp3", ".m4a", ".aac", ".ogg", ".opus") \
                        else zipfile.ZIP_DEFLATED
                    z.write(f, f"{sub}/{f.name}", compress_type=kind)
    tmp.replace(dest)
    return dest


def _safe_name(name: str) -> str | None:
    """Only top-level FILES and one level inside DIRS; nothing absolute, no '..'."""
    p = PurePosixPath(name.replace("\\", "/"))
    if p.is_absolute() or ".." in p.parts or not p.parts:
        return None
    if len(p.parts) == 1 and p.parts[0] in FILES:
        return p.parts[0]
    if len(p.parts) == 2 and p.parts[0] in DIRS and p.parts[1] not in ("", ".", ".."):
        return f"{p.parts[0]}/{p.parts[1]}"
    return None


def import_project(src: str | Path, base: Path = cfg.PROJECTS_DIR) -> Project:
    src = Path(src)
    try:
        z = zipfile.ZipFile(src)
    except (OSError, zipfile.BadZipFile) as e:
        raise ValueError("Ez nem Manim AI projektfájl (nem olvasható zip).") from e
    with z:
        names = set(z.namelist())
        if MANIFEST not in names:
            raise ValueError("Ez nem Manim AI projektfájl (hiányzik a manimai.json).")
        try:
            manifest = json.loads(z.read(MANIFEST).decode("utf-8"))
        except ValueError:
            manifest = {}
        if int(manifest.get("format") or 0) > FORMAT:
            raise ValueError("Ezt a projektfájlt az app újabb verziója készítette. Frissítsd az appot.")
        try:
            meta = json.loads(z.read("meta.json").decode("utf-8")) if "meta.json" in names else {}
        except ValueError:
            meta = {}
        title = str(meta.get("title") or manifest.get("title") or src.stem).strip() or "Importált animáció"
        base.mkdir(parents=True, exist_ok=True)
        project = Project.create(title, base=base)
        try:
            for info in z.infolist():
                if info.is_dir():
                    continue
                rel = _safe_name(info.filename)
                if rel is None:
                    continue
                parts = rel.split("/")
                target = project.root / rel if len(parts) == 1 else project.root / PROJECT_DIRS[parts[0]] / parts[1]
                target.parent.mkdir(parents=True, exist_ok=True)
                with z.open(info) as fsrc, open(target, "wb") as fdst:
                    while chunk := fsrc.read(1 << 20):
                        fdst.write(chunk)
        except Exception:
            import shutil
            shutil.rmtree(project.root, ignore_errors=True)
            raise
    # imported copy: own cost counter, not pinned; keep the title
    meta.update({"title": title, "pinned": False, "cost_usd": 0.0})
    (project.root / "meta.json").write_text(json.dumps(meta, ensure_ascii=False), encoding="utf-8")
    return project
