"""Narration audio for the scene timeline.

The user adds audio files (their own voice-over) on the timeline. Each clip is anchored to a scene:
it starts `offset` seconds after that scene's start, so it moves with the scene when speeds or
pauses change. The preview plays the clips in the app next to the silent video; the final export
mixes them into the MP4 here (PyAV, which Manim already depends on).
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


def mux(video: Path, clips: list[tuple[Path, float, float]], out: Path) -> None:
    """Writes `out`: the video stream of `video` copied as it is, plus the clips mixed into one AAC
    track. clips = [(file, start seconds, gain, trim_start, length)]: the part of the file from
    trim_start, `length` seconds long (0 = to the end). Audio past the end of the video is cut off."""
    import av
    import numpy as np

    with av.open(str(video)) as src:
        vstream = src.streams.video[0]
        duration = float(vstream.duration * vstream.time_base) if vstream.duration else \
            float(src.duration or 0) / av.time_base
    total = max(1, int(round(duration * RATE)))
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
    with av.open(str(video)) as src, av.open(str(tmp), "w") as dst:
        vin = src.streams.video[0]
        vout = dst.add_stream_from_template(vin)
        aout = dst.add_stream("aac", rate=RATE, layout="stereo")
        aout.bit_rate = 192_000
        for packet in src.demux(vin):
            if packet.dts is None:
                continue
            packet.stream = vout
            dst.mux(packet)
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
    tmp.replace(out)
