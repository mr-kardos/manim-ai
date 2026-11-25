// In-app microphone narration recorder (16-bit PCM WAV, zero external dependencies).
// Captures clean mono audio from the user's mic, reports live input level, and encodes WAV bytes
// so the Python engine can immediately drop it onto the timeline with waveform peaks.

export function createRecorder({ onLevel } = {}) {
  let ctx = null, stream = null, src = null, proc = null;
  let chunks = [], sampleRate = 44100, recording = false;

  async function start() {
    if (recording) return;
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error('A mikrofonfelvétel ebben a környezetben nem támogatott.');
    }
    stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
    });
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    ctx = new AudioCtx();
    sampleRate = ctx.sampleRate || 44100;
    src = ctx.createMediaStreamSource(stream);
    proc = ctx.createScriptProcessor(4096, 1, 1);
    chunks = [];
    recording = true;
    proc.onaudioprocess = e => {
      if (!recording) return;
      const buf = e.inputBuffer.getChannelData(0);
      chunks.push(new Float32Array(buf));
      if (onLevel) {
        let peak = 0;
        for (let i = 0; i < buf.length; i++) {
          const a = Math.abs(buf[i]);
          if (a > peak) peak = a;
        }
        onLevel(Math.min(1, peak * 1.6));
      }
    };
    src.connect(proc);
    proc.connect(ctx.destination);
  }

  function stop() {
    if (!recording) return null;
    recording = false;
    try { proc?.disconnect(); } catch {}
    try { src?.disconnect(); } catch {}
    try { stream?.getTracks().forEach(t => t.stop()); } catch {}
    try { ctx?.close(); } catch {}
    proc = src = stream = ctx = null;
    if (onLevel) onLevel(0);

    let total = 0;
    for (const c of chunks) total += c.length;
    if (total < sampleRate * 0.15) return null;   // ignore accidental <150ms taps
    const pcm = new Float32Array(total);
    let off = 0;
    for (const c of chunks) { pcm.set(c, off); off += c.length; }
    chunks = [];
    const wav = encodeWav(pcm, sampleRate);
    return { b64: toBase64(wav), duration: total / sampleRate };
  }

  return { start, stop, isRecording: () => recording };
}

function encodeWav(samples, rate) {
  const n = samples.length;
  const buf = new ArrayBuffer(44 + n * 2);
  const v = new DataView(buf);
  const str = (off, s) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  str(0, 'RIFF');
  v.setUint32(4, 36 + n * 2, true);
  str(8, 'WAVE');
  str(12, 'fmt ');
  v.setUint32(16, 16, true);         // PCM chunk size
  v.setUint16(20, 1, true);          // PCM format
  v.setUint16(22, 1, true);          // mono
  v.setUint32(24, rate, true);
  v.setUint32(28, rate * 2, true);   // byte rate
  v.setUint16(32, 2, true);          // block align
  v.setUint16(34, 16, true);         // bits per sample
  str(36, 'data');
  v.setUint32(40, n * 2, true);
  let pos = 44;
  for (let i = 0; i < n; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(pos, s < 0 ? s * 0x8000 : s * 0x7FFF, true);
    pos += 2;
  }
  return new Uint8Array(buf);
}

function toBase64(bytes) {
  let bin = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}
