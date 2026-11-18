"""Install a private TinyTeX and the LaTeX packages Manim needs.

Run by the desktop app's setup wizard:  python -m manim_agent.setup_tex --dest <dir>
Prints JSON lines: {"type": "progress", "pct": 0-100 | null, "msg": "..."} and
finally {"type": "result", "ok": true, "tex_bin": "..."} or {"type": "result", "ok": false, "error": "..."}.
"""
from __future__ import annotations

import argparse
import json
import os
import platform
import re
import shutil
import subprocess
import sys
import tarfile
import urllib.request
from pathlib import Path

RELEASES = "https://github.com/rstudio/tinytex-releases/releases"
# TinyTeX-1 has the basics (amsmath, amsfonts, xcolor ...); these are what Manim adds on top.
PACKAGES = [
    "standalone", "preview", "dvisvgm", "babel-english", "doublestroke", "physics", "rsfs",
    "relsize", "setspace", "ragged2e", "mathastext", "microtype", "xkeyval", "everysel",
    "jknapltx", "wasy", "wasysym", "fundus-calligra", "prelim2e", "count1to", "multitoc",
    "cbfonts-fd", "mathtools", "siunitx",
    # formulas in TeX Gyre Bonum Math (XeLaTeX + OpenType maths)
    "xetex", "fontspec", "unicode-math", "tex-gyre", "tex-gyre-math",
]
FALLBACK_REPO = "https://mirror.ctan.org/systems/texlive/tlnet"
NO_WINDOW = {"creationflags": 0x08000000} if os.name == "nt" else {}


def say(**ev) -> None:
    print(json.dumps(ev, ensure_ascii=False), flush=True)


def asset_name(version: str | None) -> str:
    system, machine = platform.system(), platform.machine().lower()
    if system == "Windows":
        base, ext = "TinyTeX-1-windows", "exe"
    elif system == "Darwin":
        base, ext = "TinyTeX-1-darwin", "tar.xz"
    elif machine in ("aarch64", "arm64"):
        base, ext = "TinyTeX-1-linux-arm64", "tar.xz"
    else:
        base, ext = "TinyTeX-1-linux-x86_64", "tar.xz"
    return f"{base}-v{version}.{ext}" if version else f"{base}.{ext}"


def latest_version() -> str | None:
    """Monthly release tag, read from the /latest redirect (no API rate limits)."""
    try:
        req = urllib.request.Request(f"{RELEASES}/latest", method="HEAD")
        with urllib.request.urlopen(req, timeout=30) as r:
            m = re.search(r"/tag/v([\d.]+)$", r.geturl())
            return m.group(1) if m else None
    except OSError:
        return None


def download(url: str, dest: Path) -> None:
    with urllib.request.urlopen(url, timeout=60) as r, open(dest, "wb") as f:
        total = int(r.headers.get("Content-Length") or 0)
        done, last = 0, -1
        while chunk := r.read(1 << 20):
            f.write(chunk)
            done += len(chunk)
            pct = int(done * 100 / total) if total else None
            if pct is None or pct >= last + 2:
                last = pct if pct is not None else last
                say(type="progress", pct=pct, msg=f"LaTeX letöltése: {done >> 20} / {total >> 20} MB")


def extract(archive: Path, into: Path) -> None:
    into.mkdir(parents=True, exist_ok=True)
    if archive.suffix == ".exe":
        # self-extracting 7-Zip archive: -y extracts into the working directory
        subprocess.run([str(archive), "-y"], cwd=into, check=True, stdin=subprocess.DEVNULL,
                       stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, **NO_WINDOW)
    elif shutil.which("tar"):
        subprocess.run(["tar", "xf", str(archive), "-C", str(into)], check=True, stdin=subprocess.DEVNULL)
    else:
        with tarfile.open(archive) as t:
            t.extractall(into, filter="tar")


def find_tlmgr(root: Path) -> Path | None:
    name = "tlmgr.bat" if os.name == "nt" else "tlmgr"
    for p in sorted(root.glob(f"*/bin/*/{name}")) + sorted(root.glob(f"bin/*/{name}")):
        return p.absolute()  # absolute path, but NOT resolved: tlmgr is a symlink on macOS/Linux
    return None


# A file from each package Manim can't work without: checked after installing, because on
# Windows tlmgr.bat can report success (exit code 0) even when the install failed.
REQUIRED_FILES = {
    "standalone.cls": "standalone", "preview.sty": "preview", "english.ldf": "babel-english",
    "dsfont.sty": "doublestroke", "amsmath.sty": "amsmath", "amssymb.sty": "amsfonts",
    "fontspec.sty": "fontspec", "unicode-math.sty": "unicode-math",
    "texgyrebonum-regular.otf": "tex-gyre", "texgyrebonum-math.otf": "tex-gyre-math",
}


def tlmgr(tl: Path, *args: str) -> tuple[int, str]:
    """Runs tlmgr, showing its output in the setup log as it goes."""
    p = subprocess.Popen([str(tl), *args], stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
                         encoding="utf-8", errors="replace", **NO_WINDOW)
    lines = []
    assert p.stdout is not None
    for line in p.stdout:
        line = line.rstrip()
        if line:
            lines.append(line)
            say(type="log", msg=line)
    return p.wait(), "\n".join(lines)


def missing_files(bin_dir: Path) -> list[str]:
    """Required files that kpsewhich (TinyTeX's own) can't find, plus dvisvgm if absent."""
    exe = ".exe" if os.name == "nt" else ""
    kpse = bin_dir / f"kpsewhich{exe}"
    missing = []
    for f in REQUIRED_FILES:
        r = subprocess.run([str(kpse), f], stdin=subprocess.DEVNULL, capture_output=True, text=True, **NO_WINDOW)
        if not r.stdout.strip():
            missing.append(f)
    for prog in ("dvisvgm", "xelatex"):
        if not (bin_dir / f"{prog}{exe}").exists():
            missing.append(prog)
    return missing


def install_packages(tl: Path) -> None:
    if not missing_files(tl.parent):
        say(type="progress", pct=None, msg="A LaTeX-csomagok már telepítve vannak.")
        return
    say(type="progress", pct=None, msg="LaTeX-csomagok telepítése (ez eltarthat pár percig)…")
    attempts = [
        ("install", *PACKAGES),
        ("update", "--self"),           # needed when TinyTeX is older than the package repository
        ("install", *PACKAGES),
        ("--repository", FALLBACK_REPO, "install", *PACKAGES),
    ]
    out = ""
    for i, args in enumerate(attempts):
        if i == 3:
            say(type="progress", pct=None, msg="Másik CTAN-tükör kipróbálása…")
        _, out = tlmgr(tl, *args)
        if args[0] == "update":
            continue
        missing = missing_files(tl.parent)
        if not missing:
            return
        say(type="log", msg="Még hiányzik: " + ", ".join(missing))
    raise RuntimeError("A LaTeX-csomagok telepítése nem sikerült. Hiányzik: " + ", ".join(missing)
                       + "\n\nA tlmgr utolsó üzenetei:\n" + "\n".join(out.strip().splitlines()[-15:]))


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--dest", required=True, help="folder for TinyTeX (no spaces or accents!)")
    ap.add_argument("--version", help="TinyTeX release like 2026.11 (default: latest monthly)")
    a = ap.parse_args()
    dest = Path(a.dest)
    root = dest / "tinytex"
    try:
        tl = find_tlmgr(root) if root.exists() else None
        if tl is None:
            version = a.version or latest_version()
            name = asset_name(version)
            url = f"{RELEASES}/download/v{version}/{name}" if version else f"{RELEASES}/download/daily/{name}"
            dest.mkdir(parents=True, exist_ok=True)
            archive = dest / name
            say(type="progress", pct=0, msg=f"LaTeX letöltése ({name})…")
            download(url, archive)
            say(type="progress", pct=None, msg="LaTeX kicsomagolása…")
            shutil.rmtree(root, ignore_errors=True)
            extract(archive, root)
            archive.unlink(missing_ok=True)
            tl = find_tlmgr(root)
            if tl is None:
                raise RuntimeError("tlmgr not found after extracting TinyTeX")
        install_packages(tl)
        say(type="result", ok=True, tex_bin=str(tl.parent))
    except Exception as e:  # noqa: BLE001
        say(type="result", ok=False, error=f"{type(e).__name__}: {e}")
        sys.exit(1)


if __name__ == "__main__":
    main()
