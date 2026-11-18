// Scene timeline under the preview, laid out like a video editor: a time ruler, a video track with
// one clip per scene (drag a clip's right edge to change that scene's speed, drag a pause block to
// change the hold after it), and an audio track for the user's own narration (drag clips to move
// them, drag their ends to crop them). Speeds and pauses are applied by re-rendering (engine
// render_child, no API call); audio clips are stored right away and played next to the silent
// preview, then mixed in at export.
import { convertFileSrc } from '@tauri-apps/api/core';

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const MIN_CLIP = 0.1;   // shortest audio clip after cropping, seconds
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const fmt = s => (Math.round(s * 10) / 10).toString().replace('.', ',');
const fmtX = v => (Math.round(v * 100) / 100).toString().replace('.', ',') + '×';   // speeds: 0,75×
const fmtTime = s => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0').replace('.', ',')}`;

/**
 * api: { video, esc, getData() -> tweaks event, getPlan() -> pending {speeds, pauses} | null,
 *        setPlan(plan|null), getChanges() -> pending editor changes (Map id -> value),
 *        getSpeed() -> pending whole-video speed | null, record(key) -> undo snapshot before a change,
 *        editable() -> bool, sendClips(clips), addAudio(scene, offset), seek(t) }
 */
export function createTimeline(root, api) {
  const st = { sel: null, pxs: null, drag: null, audio: new Map(), muted: false, preview: null };
  root.innerHTML = `
    <header class="tl-head">
      <button type="button" class="tl-play" title="Lejátszás / megállítás (szóköz)">▶</button>
      <span class="tl-clock">0:00,0</span>
      <h3 class="serif">Jelenetek és hang</h3>
      <span class="tl-sum"></span>
      <label class="tl-zoom" title="Nagyítás"><span>−</span><input type="range" min="0" max="100" value="0" /><span>+</span></label>
      <button type="button" class="ghost small tl-mute" title="A hangsáv némítása az előnézetben">Hang: be</button>
      <button type="button" class="small tl-add">+ Hang hozzáadása</button>
    </header>
    <p class="tl-note" hidden></p>
    <div class="tl-scroll">
      <div class="tl-canvas">
        <div class="tl-ruler"></div>
        <div class="tl-track tl-video"><span class="tl-tag">Jelenetek</span></div>
        <div class="tl-track tl-audio"><span class="tl-tag">Hang</span></div>
        <div class="tl-end" title="A videó vége"></div>
        <div class="tl-playhead"><i></i></div>
      </div>
    </div>
    <div class="tl-inspector"></div>`;
  const q = s => root.querySelector(s);
  const scroll = q('.tl-scroll'), canvas = q('.tl-canvas'), ruler = q('.tl-ruler');
  const vTrack = q('.tl-video'), aTrack = q('.tl-audio'), head = q('.tl-playhead'), endLine = q('.tl-end');
  const insp = q('.tl-inspector'), zoom = q('.tl-zoom input'), note = q('.tl-note');
  const playBtn = q('.tl-play'), clock = q('.tl-clock');

  /* ---------- model ---------- */
  const data = () => api.getData() || {};
  const sections = () => (data().sections || []).filter(s => s.duration > 0 || s.pause > 0);
  function plan() {
    const saved = data().plan || { speeds: {}, pauses: {} };
    return api.getPlan() || { speeds: { ...saved.speeds }, pauses: { ...saved.pauses } };
  }
  /** Where every scene is in the video as rendered. */
  const rendered = () => sections().map(s => ({ ...s, end: s.start + s.duration + (s.pause || 0) }));

  /** Length change (at 1× scene speed) of each scene from animation/pause lengths edited in the
      editor's Időzítés tab, so the scene bars follow those edits too. */
  function timingDeltas() {
    const d = data(), ch = api.getChanges(), g = d.speed || 1, secs = sections(), out = {};
    for (const it of d.items || []) {
      if (it.kind !== 'duration' || !ch.has(it.id) || it.t == null || it.actual == null) continue;
      let v = ch.get(it.id);
      if (v == null || Number.isNaN(v)) continue;
      const sec = secs.find(s => it.t >= s.start - 1e-6 && it.t < s.start + s.duration - 1e-6);
      if (!sec) continue;
      if (it.action === 'play') v = Math.max(v, 0.05);
      out[sec.index] = (out[sec.index] || 0) + (v / g - it.actual * (sec.speed || 1));
    }
    return out;
  }
  /** Where every scene will be with the pending speeds, pauses, whole-video speed and timings. */
  function planned() {
    const p = plan(), d = data(), deltas = timingDeltas();
    const g0 = d.speed || 1, g1 = api.getSpeed() ?? g0;
    let t = 0;
    return sections().map(s => {
      // length at 1× scene speed (with the pending whole-video speed)
      const base = Math.max(0.05, s.duration * (s.speed || 1) + (deltas[s.index] || 0)) * g0 / g1;
      const speed = p.speeds[s.index] ?? 1, pause = p.pauses[s.index] ?? 0;
      const o = { ...s, base, speed, dur: base / speed, pause, start: t };
      t += o.dur + pause;
      return o;
    });
  }
  const total = lay => (lay.length ? lay.at(-1).start + (lay.at(-1).dur ?? lay.at(-1).duration) + lay.at(-1).pause : 0);
  const pendingLayout = () => api.getPlan() != null || api.getSpeed() != null || Object.keys(timingDeltas()).length > 0;

  // video time (rendered) <-> timeline time (planned), scene by scene
  function toPlanned(t) {
    const r = rendered(), p = planned();
    for (let i = 0; i < r.length; i++) {
      if (t >= r[i].end && i < r.length - 1) continue;
      const into = t - r[i].start;
      if (into <= r[i].duration) return p[i].start + (r[i].duration ? into / r[i].duration : 0) * p[i].dur;
      return p[i].start + p[i].dur + Math.min(into - r[i].duration, p[i].pause);
    }
    return t;
  }
  function toVideo(x) {
    const r = rendered(), p = planned();
    for (let i = 0; i < p.length; i++) {
      const end = p[i].start + p[i].dur + p[i].pause;
      if (x >= end && i < p.length - 1) continue;
      const into = x - p[i].start;
      if (into <= p[i].dur) return r[i].start + (p[i].dur ? into / p[i].dur : 0) * r[i].duration;
      return r[i].start + r[i].duration + Math.min(into - p[i].dur, r[i].pause || 0);
    }
    return x;
  }

  /* ---------- audio clips ---------- */
  const clipInfo = id => data().clips?.[id] || {};
  const fileDur = c => clipInfo(c.id).duration || c.duration || 0;
  /** Clips with any crop/move being dragged right now applied. */
  const clips = () => (data().plan?.clips || []).map(c => (st.preview?.id === c.id ? { ...c, ...st.preview } : c));
  const clipLen = c => {
    const rest = Math.max(0, fileDur(c) - (c.trim_start || 0));
    return c.length > 0 ? Math.min(c.length, rest || c.length) : rest;
  };
  function clipStart(c, lay) {
    if (c.abs != null) return c.abs;   // being dragged
    if (!lay.length) return c.offset;
    const s = lay.find(x => x.index === c.scene) || lay.at(-1);
    return s.start + c.offset;
  }
  /** Scene + offset for an absolute timeline position (clips stay with their scene). */
  function anchor(x, lay) {
    const s = [...lay].reverse().find(s2 => s2.start <= x + 1e-6) || lay[0];
    return { scene: s?.index ?? 0, offset: Math.round(Math.max(0, x - (s?.start || 0)) * 100) / 100 };
  }

  /* ---------- drawing ---------- */
  function render() {
    const d = api.getData();
    root.hidden = !d || !sections().length;
    if (root.hidden) { stopAudio(); return; }
    const lay = planned();
    const clipEnd = Math.max(0, ...clips().map(c => clipStart(c, lay) + clipLen(c)));
    const span = Math.max(total(lay), clipEnd) + 1;
    const fit = Math.max(8, (scroll.clientWidth - 90) / span);
    if (!st.drag) st.pxs = fit * Math.pow(12, Number(zoom.value) / 100);   // keep the scale while dragging
    const px = t => 80 + t * st.pxs;
    canvas.style.width = Math.ceil(px(span) + 20) + 'px';
    const locked = !api.editable();
    root.classList.toggle('locked', locked);

    // ruler
    ruler.innerHTML = '';
    const step = [0.5, 1, 2, 5, 10, 15, 30, 60].find(s => s * st.pxs >= 56) || 120;
    for (let t = 0; t <= span; t += step) {
      const tick = document.createElement('span');
      tick.style.left = px(t) + 'px';
      tick.textContent = fmtTime(t).replace(/,0$/, '');
      ruler.append(tick);
    }

    // scenes
    vTrack.querySelectorAll('.tl-clip, .tl-gap').forEach(e => e.remove());
    const saved = data().plan || { speeds: {}, pauses: {} }, deltas = timingDeltas();
    const g1 = api.getSpeed();
    lay.forEach((s, i) => {
      const el = document.createElement('div');
      const changed = s.speed !== (saved.speeds[s.index] ?? 1) || deltas[s.index] || g1 != null;
      el.className = 'tl-clip' + (st.sel?.type === 'scene' && st.sel.index === s.index ? ' sel' : '') + (changed ? ' changed' : '');
      el.style.left = px(s.start) + 'px';
      el.style.width = Math.max(6, s.dur * st.pxs) + 'px';
      el.style.setProperty('--hue', String((i * 47) % 360));
      el.title = `${s.name} – ${fmt(s.dur)} mp` + (s.speed !== 1 ? `, ${fmtX(s.speed)} sebesség` : '') +
        '\nKattints a beállításokhoz; a jobb szélét húzva gyorsíthatod vagy lassíthatod.';
      el.innerHTML = `<b>${api.esc(s.name)}</b><small>${fmt(s.dur)} mp${s.speed !== 1 ? ' · ' + fmtX(s.speed) : ''}</small><i class="tl-grip"></i>`;
      el.onpointerdown = e => {
        if (locked) return;
        if (e.target.classList.contains('tl-grip')) {
          api.record();
          return startDrag(e, { kind: 'speed', index: s.index, base: s.base, x0: e.clientX, dur0: s.dur });
        }
        select({ type: 'scene', index: s.index });
        api.seek(toVideo(s.start) + 0.01);
      };
      vTrack.append(el);

      // pause after the scene: a hatched block with a grip, or a "+" to add one
      const gap = document.createElement('div');
      const pChanged = s.pause !== (saved.pauses[s.index] ?? 0);
      gap.className = 'tl-gap' + (s.pause > 0 ? ' on' : '') + (pChanged ? ' changed' : '');
      gap.style.left = px(s.start + s.dur) + 'px';
      gap.style.width = (s.pause > 0 ? s.pause * st.pxs : 0) + 'px';
      if (s.pause > 0) {
        gap.title = `Szünet: ${fmt(s.pause)} mp (az utolsó kép kimerevítve). Húzd a szélét a hosszához.`;
        gap.innerHTML = `<span>${fmt(s.pause)} mp</span><i class="tl-grip"></i>`;
        gap.onpointerdown = e => {
          if (locked) return;
          if (e.target.classList.contains('tl-grip')) {
            api.record();
            return startDrag(e, { kind: 'pause', index: s.index, x0: e.clientX, p0: s.pause });
          }
          select({ type: 'scene', index: s.index });
        };
      } else {
        const add = document.createElement('button');
        add.type = 'button'; add.className = 'tl-addgap'; add.textContent = '+';
        add.title = 'Szünet beszúrása a jelenet után (1 mp)';
        add.onclick = () => { if (!locked) { setPause(s.index, 1); select({ type: 'scene', index: s.index }); } };
        gap.append(add);
      }
      vTrack.append(gap);
    });

    // audio clips
    aTrack.querySelectorAll('.tl-aclip, .tl-empty').forEach(e => e.remove());
    if (!clips().length) {
      const e = document.createElement('button');
      e.type = 'button'; e.className = 'tl-empty';
      e.textContent = 'Ide jöhet a saját hangalámondásod: kattints, és válassz egy hangfájlt (MP3, WAV, M4A …)';
      e.onclick = () => !locked && addAudio();
      aTrack.append(e);
    }
    for (const c of clips()) {
      const info = clipInfo(c.id), len = clipLen(c), x = clipStart(c, lay);
      const cropped = (c.trim_start || 0) > 0 || (c.length > 0 && c.length < fileDur(c) - (c.trim_start || 0) - 1e-3);
      const el = document.createElement('div');
      el.className = 'tl-aclip' + (st.sel?.type === 'clip' && st.sel.id === c.id ? ' sel' : '') + (info.missing ? ' missing' : '');
      el.style.left = px(x) + 'px';
      el.style.width = Math.max(8, len * st.pxs) + 'px';
      el.title = `${c.name} – ${fmt(len)} mp${cropped ? ` (vágva, az eredeti ${fmt(fileDur(c))} mp)` : ''}.\n` +
        'Húzd a helyére; a széleit húzva vághatod. A jelenetével együtt mozog.';
      const cv = document.createElement('canvas');
      el.append(cv, Object.assign(document.createElement('b'), { textContent: info.missing ? c.name + ' (hiányzik)' : c.name }));
      for (const side of ['l', 'r']) {
        const g = document.createElement('i');
        g.className = 'tl-grip tl-crop ' + side;
        g.title = side === 'l' ? 'Húzd jobbra: az eleje levágódik' : 'Húzd balra: a vége levágódik';
        el.append(g);
      }
      el.onpointerdown = e => {
        if (locked) return;
        const side = e.target.classList.contains('tl-crop') ? (e.target.classList.contains('l') ? 'l' : 'r') : null;
        api.record();
        select({ type: 'clip', id: c.id });
        startDrag(e, { kind: side ? 'crop' : 'clip', side, id: c.id, x0: e.clientX, t0: x,
                       trim0: c.trim_start || 0, len0: len, file: fileDur(c), moved: false });
      };
      aTrack.append(el);
      requestAnimationFrame(() => drawWave(cv, info.peaks || [], c.gain ?? 1, fileDur(c), c.trim_start || 0, len));
    }

    endLine.style.left = px(total(lay)) + 'px';
    const pend = pendingLayout();
    q('.tl-sum').textContent = `${lay.length} jelenet · ${fmt(total(lay))} mp` + (pend ? ' (frissítés után)' : '');
    note.hidden = !locked && !pend;
    note.textContent = locked ? 'A szerkesztés most szünetel (renderelés fut, vagy egy régebbi változatot nézel).'
      : 'A jelenetek új hossza az „Előnézet frissítése” után kerül a videóba. A lejátszófej addig a régi videót követi.';
    q('.tl-mute').textContent = st.muted ? 'Hang: némítva' : 'Hang: be';
    if (!st.drag) renderInspector(lay);
    movePlayhead();
    prepareAudio();
  }

  /** Waveform of the cropped part [trim, trim + len] of a file that is `dur` seconds long. */
  function drawWave(cv, peaks, gain, dur, trim, len) {
    const w = cv.clientWidth, h = cv.clientHeight;
    if (!w || !h) return;
    const dpr = window.devicePixelRatio || 1;
    cv.width = w * dpr; cv.height = h * dpr;
    const g = cv.getContext('2d');
    g.scale(dpr, dpr);
    g.fillStyle = 'rgba(131, 193, 103, .85)';
    const n = peaks.length;
    if (!n || !dur) return;
    const per = n / dur, from = trim * per, span = Math.max(1e-6, len * per);
    for (let x = 0; x < w; x++) {
      const i0 = Math.floor(from + x / w * span), i1 = Math.max(i0 + 1, Math.floor(from + (x + 1) / w * span));
      let m = 0;
      for (let i = i0; i < i1 && i < n; i++) m = Math.max(m, peaks[i]);
      const a = Math.min(1, m * Math.min(gain, 2)) * (h / 2 - 1);
      g.fillRect(x, h / 2 - a, 1, Math.max(1, a * 2));
    }
  }

  function renderInspector(lay) {
    insp.innerHTML = '';
    const sel = st.sel;
    if (!sel) {
      insp.innerHTML = '<p class="hint">Kattints egy jelenetre a sebességéhez és az utána következő szünethez, vagy egy hangklipre. ' +
        'A jelenet jobb szélét húzva gyorsíthatsz/lassíthatsz, a „+” jellel szünetet szúrhatsz be, a hangklip széleit húzva vághatsz.</p>';
      return;
    }
    if (sel.type === 'scene') {
      const s = lay.find(x => x.index === sel.index);
      if (!s) { st.sel = null; return renderInspector(lay); }
      insp.innerHTML = `<div class="tl-i-title"><b>${api.esc(s.name)}</b><small>${fmt(s.base)} mp alapsebességgel → most ${fmt(s.dur)} mp</small></div>`;
      const sp = document.createElement('div'); sp.className = 'tl-i-row';
      sp.innerHTML = '<span>Sebesség</span>';
      const seg = document.createElement('div'); seg.className = 'seg';
      for (const v of SPEEDS) {
        const b = document.createElement('button');
        b.type = 'button'; b.textContent = fmtX(v);
        b.className = Math.abs(v - s.speed) < 1e-6 ? 'on' : '';
        b.onclick = () => setSpeed(s.index, v);
        seg.append(b);
      }
      const num = Object.assign(document.createElement('input'), { type: 'number', min: 0.25, max: 4, step: 0.05, value: Math.round(s.speed * 100) / 100 });
      num.title = 'Egyedi sebesség (0,25–4×)';
      num.onchange = () => num.value && setSpeed(s.index, clamp(Number(num.value), 0.25, 4));
      sp.append(seg, num);
      // length and speed are the same setting seen from two sides: either one updates the other
      const ln = document.createElement('div'); ln.className = 'tl-i-row';
      ln.innerHTML = '<span>Hossz</span>';
      const lenIn = Object.assign(document.createElement('input'), { type: 'number', min: Math.round(s.base / 4 * 100) / 100,
        max: Math.round(s.base * 4 * 100) / 100, step: 0.1, value: Math.round(s.dur * 100) / 100 });
      lenIn.onchange = () => { const v = Number(lenIn.value); if (v > 0) setSpeed(s.index, s.base / v); };
      ln.append(lenIn, Object.assign(document.createElement('small'), { textContent: `mp – a sebesség ehhez igazodik (${fmt(s.base / 4)}–${fmt(s.base * 4)} mp)` }));
      const pa = document.createElement('div'); pa.className = 'tl-i-row';
      pa.innerHTML = '<span>Szünet utána</span>';
      const pn = Object.assign(document.createElement('input'), { type: 'number', min: 0, max: 60, step: 0.25, value: s.pause });
      pn.onchange = () => setPause(s.index, clamp(Number(pn.value) || 0, 0, 60));
      pa.append(pn, Object.assign(document.createElement('small'), { textContent: 'mp – az utolsó kép ennyi ideig áll' }));
      const go = document.createElement('div'); go.className = 'tl-i-row';
      const play = Object.assign(document.createElement('button'), { type: 'button', className: 'ghost small', textContent: '▶ Lejátszás innen' });
      play.onclick = () => { api.seek(toVideo(s.start) + 0.01); api.video.play().catch(() => {}); };
      const addHere = Object.assign(document.createElement('button'), { type: 'button', className: 'ghost small', textContent: '+ Hang ehhez a jelenethez' });
      addHere.onclick = () => addAudio(s.index, 0);
      go.append(play, addHere);
      insp.append(sp, ln, pa, go);
    } else {
      const c = clips().find(x => x.id === sel.id);
      if (!c) { st.sel = null; return renderInspector(lay); }
      const len = clipLen(c), full = fileDur(c);
      const s = lay.find(x => x.index === c.scene) || lay.at(-1);
      insp.innerHTML = `<div class="tl-i-title"><b>${api.esc(c.name)}</b><small>${fmt(len)} mp, ` +
        `kezdete ${fmtTime(clipStart(c, lay))} – „${api.esc(s?.name || '')}” jelenet ${fmt(c.offset)}. másodpercében</small></div>`;
      const row = document.createElement('div'); row.className = 'tl-i-row';
      row.innerHTML = '<span>Hangerő</span>';
      const vol = Object.assign(document.createElement('input'), { type: 'range', min: 0, max: 2, step: 0.05, value: c.gain ?? 1 });
      const lab = Object.assign(document.createElement('small'), { textContent: Math.round((c.gain ?? 1) * 100) + '%' });
      vol.oninput = () => { lab.textContent = Math.round(vol.value * 100) + '%'; };
      vol.onchange = () => { api.record(); updateClip(c.id, { gain: Number(vol.value) }); };
      row.append(vol, lab);
      // crop as numbers too: from where in the file, how long
      const crop = document.createElement('div'); crop.className = 'tl-i-row';
      crop.innerHTML = '<span>Vágás</span>';
      const from = Object.assign(document.createElement('input'), { type: 'number', min: 0, max: Math.max(0, full - MIN_CLIP), step: 0.1, value: Math.round((c.trim_start || 0) * 100) / 100 });
      const lenIn = Object.assign(document.createElement('input'), { type: 'number', min: MIN_CLIP, max: full, step: 0.1, value: Math.round(len * 100) / 100 });
      from.title = 'Ennyi másodperc marad le a hangfájl elejéről';
      lenIn.title = 'Ennyi másodperc szól belőle';
      from.onchange = () => {
        const t = clamp(Number(from.value) || 0, 0, Math.max(0, full - MIN_CLIP));
        api.record();
        updateClip(c.id, { trim_start: t, length: Math.min(len, full - t) });
      };
      lenIn.onchange = () => { api.record(); updateClip(c.id, { length: clamp(Number(lenIn.value) || len, MIN_CLIP, full - (c.trim_start || 0)) }); };
      crop.append(Object.assign(document.createElement('small'), { textContent: 'eleje' }), from,
        Object.assign(document.createElement('small'), { textContent: 'mp-től, hossza' }), lenIn,
        Object.assign(document.createElement('small'), { textContent: `mp (a fájl ${fmt(full)} mp)` }));
      const row2 = document.createElement('div'); row2.className = 'tl-i-row';
      const snap = Object.assign(document.createElement('button'), { type: 'button', className: 'ghost small', textContent: 'Igazítás a jelenet elejére' });
      snap.onclick = () => { api.record(); updateClip(c.id, { offset: 0 }); };
      const uncrop = Object.assign(document.createElement('button'), { type: 'button', className: 'ghost small', textContent: 'Vágás visszaállítása' });
      uncrop.disabled = !(c.trim_start > 0 || c.length > 0);
      uncrop.onclick = () => { api.record(); updateClip(c.id, { trim_start: 0, length: 0 }); };
      const del = Object.assign(document.createElement('button'), { type: 'button', className: 'ghost small danger', textContent: 'Törlés' });
      del.title = 'Eltávolítás az idővonalról (visszavonható)';
      del.onclick = () => { api.record(); st.sel = null; api.sendClips(clips().filter(x => x.id !== c.id)); };
      row2.append(snap, uncrop, del);
      insp.append(row, crop, row2);
    }
  }

  function select(sel) { st.sel = sel; render(); }

  /* ---------- edits ---------- */
  function setSpeed(index, v, record = true) {
    const p = plan();
    v = Math.round(clamp(v, 0.25, 4) * 100) / 100;
    if (record) api.record();
    if (Math.abs(v - 1) < 1e-6) delete p.speeds[index]; else p.speeds[index] = v;
    commitPlan(p);
  }
  function setPause(index, v, record = true) {
    const p = plan();
    v = Math.round(clamp(v, 0, 60) * 100) / 100;
    if (record) api.record();
    if (v <= 0) delete p.pauses[index]; else p.pauses[index] = v;
    commitPlan(p);
  }
  function commitPlan(p) {
    const saved = data().plan || { speeds: {}, pauses: {} };
    const norm = o => JSON.stringify(Object.entries(o).map(([k, v]) => [String(k), Number(v)]).sort());
    const same = norm(p.speeds) === norm(saved.speeds) && norm(p.pauses) === norm(saved.pauses);
    api.setPlan(same ? null : p);
    render();
  }
  function updateClip(id, change) {
    api.sendClips((data().plan?.clips || []).map(c => (c.id === id ? { ...c, ...change } : c)));
  }
  function addAudio(scene, offset) {
    if (scene == null) {   // at the playhead
      const lay = planned(), a = anchor(toPlanned(api.video.currentTime || 0), lay);
      scene = a.scene; offset = a.offset;
    }
    api.addAudio(scene, Math.round(offset * 100) / 100);
  }

  function startDrag(e, d) {
    e.preventDefault();
    st.drag = d;
    document.body.classList.add('tl-dragging');
  }
  window.addEventListener('pointermove', e => {
    const d = st.drag;
    if (!d) return;
    const dt = (e.clientX - d.x0) / st.pxs;
    if (Math.abs(e.clientX - d.x0) > 3) d.moved = true;
    if (d.kind === 'speed') {
      const dur = Math.max(0.05, d.dur0 + dt);
      const p = plan(), v = Math.round(clamp(d.base / dur, 0.25, 4) * 20) / 20;
      if (Math.abs(v - 1) < 1e-6) delete p.speeds[d.index]; else p.speeds[d.index] = v;
      commitPlan(p);
    } else if (d.kind === 'pause') {
      const p = plan(), v = Math.round(clamp(d.p0 + dt, 0, 60) * 4) / 4;
      if (v <= 0) delete p.pauses[d.index]; else p.pauses[d.index] = v;
      commitPlan(p);
    } else if (d.moved) {
      st.preview = { id: d.id, ...dragResult(d, dt) };
      render();
    }
  });
  /** New position / crop of an audio clip being dragged by dt seconds. */
  function dragResult(d, dt) {
    if (d.kind === 'clip') return { abs: Math.max(0, d.t0 + dt) };
    if (d.side === 'r') return { abs: d.t0, length: Math.round(clamp(d.len0 + dt, MIN_CLIP, d.file - d.trim0) * 100) / 100 };
    // left edge: the start of the sound moves with the edge, so the rest stays where it was
    const shift = clamp(dt, Math.max(-d.trim0, -d.t0), d.len0 - MIN_CLIP);
    return { abs: d.t0 + shift, trim_start: Math.round((d.trim0 + shift) * 100) / 100,
             length: Math.round((d.len0 - shift) * 100) / 100 };
  }
  window.addEventListener('pointerup', e => {
    const d = st.drag;
    if (!d) return;
    st.drag = null; st.preview = null;
    document.body.classList.remove('tl-dragging');
    if ((d.kind === 'clip' || d.kind === 'crop') && d.moved) {
      const { abs, ...rest } = dragResult(d, (e.clientX - d.x0) / st.pxs);
      updateClip(d.id, { ...anchor(abs, planned()), ...rest });
    }
    render();
  });

  // ruler: click or drag to seek
  ruler.onpointerdown = e => {
    const seekAt = ev => {
      const r = canvas.getBoundingClientRect();
      api.seek(toVideo(Math.max(0, (ev.clientX - r.left - 80) / st.pxs)));
    };
    seekAt(e);
    const mv = ev => seekAt(ev);
    const up = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up);
  };
  zoom.oninput = () => render();
  q('.tl-add').onclick = () => { if (api.editable()) addAudio(st.sel?.type === 'scene' ? st.sel.index : null, 0); };
  q('.tl-mute').onclick = () => { st.muted = !st.muted; syncAudio(); render(); };
  playBtn.onclick = () => togglePlay();
  new ResizeObserver(() => { if (!root.hidden && !st.drag) render(); }).observe(scroll);

  /* ---------- playback, playhead and narration ---------- */
  function togglePlay() {
    const v = api.video;
    if (v.hidden || !v.src) return;
    if (v.paused || v.ended) v.play().catch(() => {}); else v.pause();
  }
  function movePlayhead() {
    const v = api.video;
    playBtn.textContent = v.paused || v.ended ? '▶' : '❚❚';
    playBtn.classList.toggle('on', !(v.paused || v.ended));
    clock.textContent = fmtTime(v.currentTime || 0);
    if (st.pxs == null) return;
    const x = 80 + toPlanned(v.currentTime || 0) * st.pxs;
    head.style.left = x + 'px';
    if (!v.paused && (x < scroll.scrollLeft + 40 || x > scroll.scrollLeft + scroll.clientWidth - 40)) scroll.scrollLeft = x - 120;
  }
  function prepareAudio() {
    const want = new Set();
    for (const c of clips()) {
      const info = clipInfo(c.id);
      if (!info.url || info.missing) continue;
      want.add(c.id);
      if (!st.audio.has(c.id)) {
        const a = new Audio(convertFileSrc(info.url));
        a.preload = 'auto';
        st.audio.set(c.id, a);
      }
    }
    for (const [id, a] of st.audio) if (!want.has(id)) { a.pause(); st.audio.delete(id); }
    syncAudio();
  }
  function stopAudio() { for (const a of st.audio.values()) a.pause(); }
  /** Keeps every narration clip in step with the video (positions as rendered, crop applied). */
  function syncAudio() {
    const v = api.video, t = v.currentTime || 0, r = rendered();
    for (const c of clips()) {
      const a = st.audio.get(c.id);
      if (!a) continue;
      const start = clipStart({ ...c, abs: null }, r), len = clipLen(c), trim = c.trim_start || 0;
      const inside = t >= start && t < start + len;
      const want = trim + (t - start);
      a.volume = clamp(c.gain ?? 1, 0, 1);
      a.playbackRate = v.playbackRate || 1;
      if (v.paused || v.hidden || !inside || st.muted) { if (!a.paused) a.pause(); if (inside) a.currentTime = want; continue; }
      if (Math.abs(a.currentTime - want) > 0.2) a.currentTime = want;
      if (a.paused) a.play().catch(() => {});
    }
  }
  for (const ev of ['play', 'pause', 'seeked', 'ratechange', 'emptied', 'ended']) api.video.addEventListener(ev, () => { syncAudio(); movePlayhead(); });
  api.video.addEventListener('timeupdate', () => { syncAudio(); movePlayhead(); });
  (function tick() { if (!api.video.paused) movePlayhead(); requestAnimationFrame(tick); })();

  return { render, stopAudio, select, togglePlay };
}
