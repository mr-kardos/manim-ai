"""Narration audio and overlay videos for the scene timeline.

The user adds audio files (their own voice-over) on the timeline. Each clip is anchored to a scene:
it starts `offset` seconds after that scene's start, so it moves with the scene when speeds or
pauses change. The preview plays the clips in the app next to the silent video; the final export
mixes them into the MP4 here (PyAV, which Manim already depends on).

Overlay videos (e.g. a green-screen speaker) sit on their own track, anchored the same way. Their
sound becomes a linked audio clip that the timeline moves, cuts and trims together with the video.
At export the overlays are scaled, chroma-keyed and composited onto every frame (compose()).
"""
from __future__ import annotations

import json
import re
import shutil
import uuid
from fractions import Fraction
from pathlib import Path

RATE = 48000
PEAKS_PER_S = 25
VIDEO_EXTENSIONS = {".mp4", ".mov", ".webm", ".mkv", ".m4v", ".avi"}
EXTENSIONS = {".mp3", ".wav", ".m4a", ".aac", ".ogg", ".oga", ".opus", ".flac", ".webm", ".mp4", ".wma"}


class AudioError(Exception):
    pass


def _decode(path: Path):
    """The whole file as float32 stereo samples at RATE: numpy array of shape (2, n)."""
    import av
    import numpy as np

    chunks = []
    try:
        with av.open(str(path)) as container:
            if not container.streams.audio:
                raise AudioError("Ebben a fájlban nincs hangsáv.")
            stream = container.streams.audio[0]
            resampler = av.AudioResampler(format="fltp", layout="stereo", rate=RATE)
            for frame in container.decode(stream):
                for out in resampler.resample(frame):
                    chunks.append(out.to_ndarray())
            for out in resampler.resample(None):
                chunks.append(out.to_ndarray())
    except AudioError:
        raise
    except Exception as e:  # noqa: BLE001 - PyAV raises many kinds
        raise AudioError(f"A hangfájl nem olvasható: {e}") from None
    if not chunks:
        return np.zeros((2, 0), dtype="float32")
    return np.concatenate(chunks, axis=1).astype("float32")


def _peaks(samples, per_s: int = PEAKS_PER_S) -> list[float]:
    import numpy as np

    if samples.shape[1] == 0:
        return []
    mono = np.abs(samples).max(axis=0)
    step = max(1, RATE // per_s)
    n = -(-mono.shape[0] // step)
    padded = np.zeros(n * step, dtype="float32")
    padded[: mono.shape[0]] = mono
    peaks = padded.reshape(n, step).max(axis=1)
    top = float(peaks.max()) or 1.0
    return [round(float(v) / top, 3) for v in peaks]


def import_file(audio_dir: Path, src: str) -> dict:
    """Copies an audio file into the project and returns the clip's file name, duration and waveform."""
    src_path = Path(src)
    if not src_path.is_file():
        raise AudioError("A fájl nem található.")
    if src_path.suffix.lower() not in EXTENSIONS:
        raise AudioError("Ezt a formátumot nem ismerem. MP3, WAV, M4A, OGG vagy FLAC fájlt válassz.")
    audio_dir.mkdir(parents=True, exist_ok=True)
    stem = re.sub(r"[^\w\-]+", "-", src_path.stem, flags=re.ASCII).strip("-")[:40] or "hang"
    name = f"{stem}-{uuid.uuid4().hex[:6]}{src_path.suffix.lower()}"
    dst = audio_dir / name
    shutil.copy2(src_path, dst)
    try:
        info = probe(dst)
    except AudioError:
        dst.unlink(missing_ok=True)
        raise
    return {"file": name, "name": src_path.name, **info}


def import_bytes(audio_dir: Path, raw: bytes, display_name: str = "Narráció.wav") -> dict:
    """Saves recorded audio bytes (e.g. WAV from the in-app mic recorder) into the project and probes it."""
    if not raw:
        raise AudioError("A felvétel üres.")
    audio_dir.mkdir(parents=True, exist_ok=True)
    p = Path(display_name)
    ext = p.suffix.lower() if p.suffix.lower() in EXTENSIONS else ".wav"
    stem = re.sub(r"[^\w\-]+", "-", p.stem, flags=re.ASCII).strip("-")[:40] or "narracio"
    name = f"{stem}-{uuid.uuid4().hex[:6]}{ext}"
    dst = audio_dir / name
    dst.write_bytes(raw)
    try:
        info = probe(dst)
    except AudioError:
        dst.unlink(missing_ok=True)
        raise
    return {"file": name, "name": p.name or f"Narráció{ext}", **info}


def import_video(overlay_dir: Path, src: str) -> dict:
    """Copies a video into the project's overlay folder: file name, duration, size, whether it has sound."""
    src_path = Path(src)
    if not src_path.is_file():
        raise AudioError("A fájl nem található.")
    if src_path.suffix.lower() not in VIDEO_EXTENSIONS:
        raise AudioError("Ezt a videóformátumot nem ismerem. MP4, MOV, WEBM vagy MKV fájlt válassz.")
    overlay_dir.mkdir(parents=True, exist_ok=True)
    stem = re.sub(r"[^\w\-]+", "-", src_path.stem, flags=re.ASCII).strip("-")[:40] or "video"
    name = f"{stem}-{uuid.uuid4().hex[:6]}{src_path.suffix.lower()}"
    dst = overlay_dir / name
    shutil.copy2(src_path, dst)
    try:
        info = probe_video(dst)
    except AudioError:
        dst.unlink(missing_ok=True)
        raise
    return {"file": name, "name": src_path.name, **info}


def probe_video(path: Path) -> dict:
    """Duration, frame size and sound of an overlay video."""
    import av

    try:
        with av.open(str(path)) as c:
            if not c.streams.video:
                raise AudioError("Ebben a fájlban nincs videósáv.")
            v = c.streams.video[0]
            dur = float(v.duration * v.time_base) if v.duration else float(c.duration or 0) / av.time_base
            return {"duration": round(dur, 3), "width": v.codec_context.width, "height": v.codec_context.height,
                    "has_audio": bool(c.streams.audio)}
    except AudioError:
        raise
    except Exception as e:  # noqa: BLE001
        raise AudioError(f"A videó nem olvasható: {e}") from None


def probe(path: Path) -> dict:
    """Duration and waveform of a clip (cached next to it)."""
    cache = path.with_name(path.name + ".peaks.json")
    try:
        data = json.loads(cache.read_text(encoding="utf-8"))
        if data.get("mtime") == path.stat().st_mtime:
            return {"duration": data["duration"], "peaks": data["peaks"]}
    except (OSError, ValueError, KeyError):
        pass
    samples = _decode(path)
    info = {"duration": round(samples.shape[1] / RATE, 3), "peaks": _peaks(samples)}
    try:
        cache.write_text(json.dumps({"mtime": path.stat().st_mtime, **info}), encoding="utf-8")
    except OSError:
        pass
    return info


def clip_starts(clips: list[dict], sections: list[dict]) -> list[float]:
    """Absolute start time of each clip in a video with these scenes."""
    starts = []
    for c in clips:
        sec = next((s for s in sections if s.get("index") == c.get("scene")), None)
        base = sec["start"] if sec else 0.0
        starts.append(base + float(c.get("offset") or 0))
    return starts


def _hex_rgb(color: str):
    color = (color or "#00FF00").lstrip("#")
    return tuple(int(color[i:i + 2], 16) / 255 for i in (0, 2, 4))


def _chroma(rgb):
    """Cb, Cr (BT.601) of float RGB in 0-1, for keying."""
    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    return -0.168736 * r - 0.331264 * g + 0.5 * b, 0.5 * r - 0.418688 * g - 0.081312 * b


def key_alpha(rgb, color: str, tol: float):
    """Alpha (0 = keyed out) of an RGB image in 0-1 for a chroma key colour. The same formula runs in
    the app's preview (timeline.js keyFrame), so what the user sees is what gets exported."""
    import numpy as np

    kr, kg, kb = _hex_rgb(color)
    kcb, kcr = _chroma(np.array([kr, kg, kb], dtype="float32"))
    cb, cr = _chroma(rgb)
    d = np.sqrt((cb - kcb) ** 2 + (cr - kcr) ** 2)
    thr = 0.04 + float(tol) * 0.3
    alpha = np.clip((d - thr) / 0.08, 0.0, 1.0)
    # spill: the key colour's dominant channel may not exceed the others where the edge is soft
    ch = int(np.argmax([kr, kg, kb]))
    others = [i for i in range(3) if i != ch]
    cap = np.maximum(rgb[..., others[0]], rgb[..., others[1]])
    soft = alpha < 1
    rgb[..., ch] = np.where(soft, np.minimum(rgb[..., ch], cap), rgb[..., ch])
    return alpha


class _OverlayReader:
    """Frames of one overlay video, read forward as the export advances, scaled to the given size."""

    def __init__(self, path: Path, size: tuple[int, int]):
        import av
        self.c = av.open(str(path))
        self.stream = self.c.streams.video[0]
        self.frames = self.c.decode(self.stream)
        self.size = size
        self.cur, self.cur_t, self.next = None, -1.0, None

    def at(self, t: float):
        """RGB float image (h, w, 3) shown at t seconds into the file, or None past its end."""
        while True:
            if self.next is None:
                try:
                    self.next = next(self.frames)
                except StopIteration:
                    return self.cur
            nt = float(self.next.time or 0.0)
            if nt > t + 1e-4 and self.cur is not None:
                return self.cur
            f = self.next.reformat(width=self.size[0], height=self.size[1], format="rgb24")
            self.cur = f.to_ndarray().astype("float32") / 255.0
            self.cur_t, self.next = nt, None

    def close(self):
        try:
            self.c.close()
        except Exception:  # noqa: BLE001
            pass


def compose(video: Path, clips: list[tuple], overlays: list[dict], out: Path, on_progress=None) -> None:
    """Writes `out`: `video` with the overlay videos composited on top (re-encoded with x264; the
    stream is copied as it is when there are none) and the audio clips mixed into one AAC track.
    clips = [(file, start seconds, gain, trim_start, length)]: the part of the file from trim_start,
    `length` seconds long (0 = to the end). overlays = [{"path", "start", "trim_start", "length",
    "x", "y", "w", "key", "key_color", "key_tol"}]. Anything past the end of the video is cut off."""
    import av
    import numpy as np

    with av.open(str(video)) as src:
        vstream = src.streams.video[0]
        duration = float(vstream.duration * vstream.time_base) if vstream.duration else \
            float(src.duration or 0) / av.time_base
    total = max(1, int(round(duration * RATE)))
    mix = None
    if clips:
        mix = np.zeros((2, total), dtype="float32")
        for path, start, gain, *crop in clips:
            samples = _decode(path) * float(gain)
            trim, length = (list(crop) + [0, 0])[:2]
            a = int(round(max(0.0, float(trim or 0)) * RATE))
            b = a + int(round(float(length) * RATE)) if length and float(length) > 0 else samples.shape[1]
            samples = samples[:, a:b]
            at = int(round(max(0.0, start) * RATE))
            if at >= total:
                continue
            n = min(samples.shape[1], total - at)
            mix[:, at:at + n] += samples[:, :n]
        np.clip(mix, -1.0, 1.0, out=mix)

    tmp = out.with_name(out.stem + ".tmp" + out.suffix)
    readers = []
    try:
        with av.open(str(video)) as src, av.open(str(tmp), "w") as dst:
            vin = src.streams.video[0]
            W, H = vin.codec_context.width, vin.codec_context.height
            if overlays:
                rate = vin.average_rate or Fraction(60)
                vout = dst.add_stream("libx264", rate=rate)
                vout.width, vout.height, vout.pix_fmt = W, H, "yuv420p"
                vout.options = {"crf": "17", "preset": "medium"}
                for o in overlays:
                    info = probe_video(o["path"])
                    ow = max(2, int(round(o["w"] * W / 2)) * 2)
                    oh = max(2, int(round(ow * info["height"] / max(1, info["width"]) / 2)) * 2)
                    o = {**o, "ow": ow, "oh": oh, "end": o["start"] + (o["length"] or max(0.0, info["duration"] - o["trim_start"]))}
                    readers.append((o, _OverlayReader(o["path"], (ow, oh))))
            else:
                vout = dst.add_stream_from_template(vin)
            aout = None
            if mix is not None:
                aout = dst.add_stream("aac", rate=RATE, layout="stereo")
                aout.bit_rate = 192_000

            if overlays:
                tb = Fraction(rate.denominator, rate.numerator)
                n_frames = max(1, int(duration * float(rate)))
                for i, frame in enumerate(src.decode(vin)):
                    t = float(frame.time or 0.0)
                    img = frame.to_ndarray(format="rgb24")
                    for o, rd in readers:
                        if not (o["start"] <= t < o["end"]):
                            continue
                        ov = rd.at(o["trim_start"] + t - o["start"])
                        if ov is None:
                            continue
                        ov = ov.copy()
                        alpha = key_alpha(ov, o["key_color"], o["key_tol"]) if o["key"] else np.ones(ov.shape[:2], "float32")
                        cx, cy = int(round(o["x"] * W)), int(round(o["y"] * H))
                        x0, y0 = cx - o["ow"] // 2, cy - o["oh"] // 2
                        ax0, ay0, ax1, ay1 = max(0, x0), max(0, y0), min(W, x0 + o["ow"]), min(H, y0 + o["oh"])
                        if ax1 <= ax0 or ay1 <= ay0:
                            continue
                        part = ov[ay0 - y0:ay1 - y0, ax0 - x0:ax1 - x0]
                        al = alpha[ay0 - y0:ay1 - y0, ax0 - x0:ax1 - x0, None]
                        base = img[ay0:ay1, ax0:ax1].astype("float32") / 255.0
                        img[ay0:ay1, ax0:ax1] = np.clip((part * al + base * (1 - al)) * 255.0 + 0.5, 0, 255).astype("uint8")
                    of = av.VideoFrame.from_ndarray(img, format="rgb24")
                    of.pts, of.time_base = i, tb
                    for packet in vout.encode(of):
                        dst.mux(packet)
                    if on_progress and i % 30 == 0:
                        on_progress(min(99, round(100 * i / n_frames)))
                for packet in vout.encode(None):
                    dst.mux(packet)
            else:
                for packet in src.demux(vin):
                    if packet.dts is None:
                        continue
                    packet.stream = vout
                    dst.mux(packet)

            if aout is not None:
                block = 1024
                for i in range(0, total, block):
                    chunk = np.ascontiguousarray(mix[:, i:i + block])
                    frame = av.AudioFrame.from_ndarray(chunk, format="fltp", layout="stereo")
                    frame.sample_rate = RATE
                    frame.pts = i
                    frame.time_base = Fraction(1, RATE)
                    for packet in aout.encode(frame):
                        dst.mux(packet)
                for packet in aout.encode(None):
                    dst.mux(packet)
    finally:
        for _, rd in readers:
            rd.close()
    tmp.replace(out)


def mux(video: Path, clips: list[tuple], out: Path) -> None:
    """Audio clips only (see compose)."""
    compose(video, clips, [], out)
