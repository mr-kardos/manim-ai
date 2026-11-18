// Scene timeline under the preview, laid out like a video editor: a time ruler, a video track with
// one clip per scene (drag a clip's right edge to change that scene's speed, drag a pause block to
// change the hold after it), and an audio track for the user's own narration (drag clips to move
// them). Speeds and pauses are applied by re-rendering (engine render_child, no API call); audio
// clips are stored right away and played next to the silent preview, then mixed in at export.
import { convertFileSrc } from '@tauri-apps/api/core';

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const fmt = s => (Math.round(s * 10) / 10).toString().replace('.', ',');
const fmtX = v => (Math.round(v * 100) / 100).toString().replace('.', ',') + '×';   // speeds: 0,75×
const fmtTime = s => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0').replace('.', ',')}`;

/**
 * api: { video, esc, toast, getData() -> tweaks event, getPlan() -> pending {speeds, pauses} | null,
 *        setPlan(plan|null), editable() -> bool, sendClips(clips), addAudio(scene, offset), seek(t) }
 */
export function createTimeline(root, api) {
  const st = { sel: null, pxs: null, drag: null, audio: new Map(), muted: false };
  root.innerHTML = `
    <header class="tl-head">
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

  /* ---------- model ---------- */
  const data = () => api.getData() || {};
  const sections = () => (data().sections || []).filter(s => s.duration > 0 || s.pause > 0);
  function plan() {
    const saved = data().plan || { speeds: {}, pauses: {} };
    return api.getPlan() || { speeds: { ...saved.speeds }, pauses: { ...saved.pauses } };
  }
  /** Where every scene is in the video as rendered. */
  const rendered = () => sections().map(s => ({ ...s, end: s.start + s.duration + (s.pause || 0) }));
  /** Where every scene will be with the pending speeds and pauses. */
  function planned() {
    const p = plan();
    let t = 0;
    return sections().map(s => {
      const base = s.duration * (s.speed || 1);          // length at 1× speed
      const speed = p.speeds[s.index] ?? 1, pause = p.pauses[s.index] ?? 0;
      const o = { ...s, base, speed, dur: base / speed, pause, start: t };
      t += o.dur + pause;
      return o;
    });
  }
  const total = lay => (lay.length ? lay.at(-1).start + (lay.at(-1).dur ?? lay.at(-1).duration) + lay.at(-1).pause : 0);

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
  function clipStart(c, lay) {
    if (!lay.length) return c.offset;
    const s = lay.find(x => x.index === c.scene) || lay.at(-1);
    return s.start + c.offset;
  }
  const clips = () => data().plan?.clips || [];
  const clipInfo = id => data().clips?.[id] || {};

  /* ---------- drawing ---------- */
  function render() {
    const d = api.getData();
    root.hidden = !d || !sections().length;
    if (root.hidden) { stopAudio(); return; }
    const lay = planned();
    const clipEnd = Math.max(0, ...clips().map(c => clipStart(c, lay) + (clipInfo(c.id).duration || c.duration || 0)));
    const span = Math.max(total(lay), clipEnd) + 1;
    const fit = Math.max(8, (scroll.clientWidth - 90) / span);
    st.pxs = fit * Math.pow(12, Number(zoom.value) / 100);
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
    const p = plan(), saved = data().plan || { speeds: {}, pauses: {} };
    lay.forEach((s, i) => {
      const el = document.createElement('div');
      const changed = (p.speeds[s.index] ?? 1) !== (saved.speeds[s.index] ?? 1);
      el.className = 'tl-clip' + (st.sel?.type === 'scene' && st.sel.index === s.index ? ' sel' : '') + (changed ? ' changed' : '');
      el.style.left = px(s.start) + 'px';
      el.style.width = Math.max(6, s.dur * st.pxs) + 'px';
      el.style.setProperty('--hue', String((i * 47) % 360));
      el.title = `${s.name} – ${fmt(s.dur)} mp` + (s.speed !== 1 ? `, ${fmtX(s.speed)} sebesség` : '') +
        '\nKattints a beállításokhoz; a jobb szélét húzva gyorsíthatod vagy lassíthatod.';
      el.innerHTML = `<b>${api.esc(s.name)}</b><small>${fmt(s.dur)} mp${s.speed !== 1 ? ' · ' + fmtX(s.speed) : ''}</small><i class="tl-grip"></i>`;
      el.onpointerdown = e => {
        if (locked) return;
        if (e.target.classList.contains('tl-grip')) return startDrag(e, { kind: 'speed', index: s.index, base: s.base, x0: e.clientX, dur0: s.dur });
        select({ type: 'scene', index: s.index });
        api.seek(toVideo(s.start) + 0.01);
      };
      vTrack.append(el);

      // pause after the scene: a hatched block with a grip, or a "+" to add one
      const gap = document.createElement('div');
      const pChanged = (p.pauses[s.index] ?? 0) !== (saved.pauses[s.index] ?? 0);
      gap.className = 'tl-gap' + (s.pause > 0 ? ' on' : '') + (pChanged ? ' changed' : '');
      gap.style.left = px(s.start + s.dur) + 'px';
      gap.style.width = (s.pause > 0 ? s.pause * st.pxs : 0) + 'px';
      if (s.pause > 0) {
        gap.title = `Szünet: ${fmt(s.pause)} mp (az utolsó kép kimerevítve). Húzd a szélét a hosszához.`;
        gap.innerHTML = `<span>${fmt(s.pause)} mp</span><i class="tl-grip"></i>`;
        gap.onpointerdown = e => {
          if (locked) return;
          if (e.target.classList.contains('tl-grip')) return startDrag(e, { kind: 'pause', index: s.index, x0: e.clientX, p0: s.pause });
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
      const info = clipInfo(c.id), dur = info.duration || c.duration || 1;
      const el = document.createElement('div');
      el.className = 'tl-aclip' + (st.sel?.type === 'clip' && st.sel.id === c.id ? ' sel' : '') + (info.missing ? ' missing' : '');
      el.style.left = px(clipStart(c, lay)) + 'px';
      el.style.width = Math.max(8, dur * st.pxs) + 'px';
      el.title = `${c.name} – ${fmt(dur)} mp. Húzd a helyére; a jelenetével együtt mozog.`;
      const cv = document.createElement('canvas');
      el.append(cv, Object.assign(document.createElement('b'), { textContent: info.missing ? c.name + ' (hiányzik)' : c.name }));
      el.onpointerdown = e => {
        if (locked) return;
        select({ type: 'clip', id: c.id });
        startDrag(e, { kind: 'clip', id: c.id, x0: e.clientX, t0: clipStart(c, planned()), moved: false });
      };
      aTrack.append(el);
      requestAnimationFrame(() => drawWave(cv, info.peaks || [], c.gain ?? 1));
    }

    endLine.style.left = px(total(lay)) + 'px';
    const pend = api.getPlan() != null;
    q('.tl-sum').textContent = `${lay.length} jelenet · ${fmt(total(lay))} mp` + (pend ? ' (frissítés után)' : '');
    note.hidden = !locked && !pend;
    note.textContent = locked ? 'A szerkesztés most szünetel (renderelés fut, vagy egy régebbi változatot nézel).'
      : 'A sebességek és szünetek az „Előnézet frissítése” után kerülnek a videóba. A lejátszófej addig a régi videót követi.';
    q('.tl-mute').textContent = st.muted ? 'Hang: némítva' : 'Hang: be';
    renderInspector(lay);
    movePlayhead();
    prepareAudio();
  }

  function drawWave(cv, peaks, gain) {
    const w = cv.clientWidth, h = cv.clientHeight;
    if (!w || !h) return;
    const dpr = window.devicePixelRatio || 1;
    cv.width = w * dpr; cv.height = h * dpr;
    const g = cv.getContext('2d');
    g.scale(dpr, dpr);
    g.fillStyle = 'rgba(131, 193, 103, .85)';
    const n = peaks.length;
    if (!n) return;
    for (let x = 0; x < w; x++) {
      const i0 = Math.floor(x / w * n), i1 = Math.max(i0 + 1, Math.floor((x + 1) / w * n));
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
        'A jelenet jobb szélét húzva gyorsíthatsz/lassíthatsz, a „+” jellel szünetet szúrhatsz be.</p>';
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
      const num = Object.assign(document.createElement('input'), { type: 'number', min: 0.25, max: 4, step: 0.05, value: s.speed });
      num.title = 'Egyedi sebesség (0,25–4×)';
      num.onchange = () => num.value && setSpeed(s.index, clamp(Number(num.value), 0.25, 4));
      sp.append(seg, num);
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
      insp.append(sp, pa, go);
    } else {
      const c = clips().find(x => x.id === sel.id);
      if (!c) { st.sel = null; return renderInspector(lay); }
      const info = clipInfo(c.id);
      const s = lay.find(x => x.index === c.scene) || lay.at(-1);
      insp.innerHTML = `<div class="tl-i-title"><b>${api.esc(c.name)}</b><small>${fmt(info.duration || c.duration)} mp, ` +
        `kezdete ${fmtTime(clipStart(c, lay))} – „${api.esc(s?.name || '')}” jelenet ${fmt(c.offset)}. másodpercében</small></div>`;
      const row = document.createElement('div'); row.className = 'tl-i-row';
      row.innerHTML = '<span>Hangerő</span>';
      const vol = Object.assign(document.createElement('input'), { type: 'range', min: 0, max: 2, step: 0.05, value: c.gain ?? 1 });
      const lab = Object.assign(document.createElement('small'), { textContent: Math.round((c.gain ?? 1) * 100) + '%' });
      vol.oninput = () => { lab.textContent = Math.round(vol.value * 100) + '%'; };
      vol.onchange = () => updateClip(c.id, { gain: Number(vol.value) });
      row.append(vol, lab);
      const row2 = document.createElement('div'); row2.className = 'tl-i-row';
      const snap = Object.assign(document.createElement('button'), { type: 'button', className: 'ghost small', textContent: 'Igazítás a jelenet elejére' });
      snap.onclick = () => updateClip(c.id, { offset: 0 });
      const del = Object.assign(document.createElement('button'), { type: 'button', className: 'ghost small danger', textContent: 'Törlés' });
      del.onclick = () => { if (confirm(`Törlöd a(z) „${c.name}” hangklipet az idővonalról?`)) { st.sel = null; api.sendClips(clips().filter(x => x.id !== c.id)); } };
      row2.append(snap, del);
      insp.append(row, row2);
    }
  }

  function select(sel) { st.sel = sel; render(); }

  /* ---------- edits ---------- */
  function setSpeed(index, v) {
    const p = plan();
    v = Math.round(clamp(v, 0.25, 4) * 100) / 100;
    if (Math.abs(v - 1) < 1e-6) delete p.speeds[index]; else p.speeds[index] = v;
    commitPlan(p);
  }
  function setPause(index, v) {
    const p = plan();
    v = Math.round(clamp(v, 0, 60) * 100) / 100;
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
    api.sendClips(clips().map(c => (c.id === id ? { ...c, ...change } : c)));
  }
  function addAudio(scene, offset) {
    if (scene == null) {   // at the playhead
      const x = toPlanned(api.video.currentTime || 0), lay = planned();
      const s = [...lay].reverse().find(x2 => x2.start <= x + 1e-6) || lay[0];
      scene = s?.index ?? 0; offset = s ? Math.max(0, x - s.start) : 0;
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
    if (d.kind === 'speed') {
      const dur = Math.max(0.05, d.dur0 + dt);
      const p = plan(), v = Math.round(clamp(d.base / dur, 0.25, 4) * 20) / 20;
      if (Math.abs(v - 1) < 1e-6) delete p.speeds[d.index]; else p.speeds[d.index] = v;
      commitPlan(p);
    } else if (d.kind === 'pause') {
      const p = plan(), v = Math.round(clamp(d.p0 + dt, 0, 60) * 4) / 4;
      if (v <= 0) delete p.pauses[d.index]; else p.pauses[d.index] = v;
      commitPlan(p);
    } else if (d.kind === 'clip') {
      if (Math.abs(e.clientX - d.x0) > 3) d.moved = true;
      const el = aTrack.querySelector('.tl-aclip.sel');
      if (el && d.moved) el.style.left = (80 + Math.max(0, d.t0 + dt) * st.pxs) + 'px';
    }
  });
  window.addEventListener('pointerup', e => {
    const d = st.drag;
    if (!d) return;
    st.drag = null;
    document.body.classList.remove('tl-dragging');
    if (d.kind === 'clip' && d.moved) {
      const x = Math.max(0, d.t0 + (e.clientX - d.x0) / st.pxs);
      const lay = planned();
      const s = [...lay].reverse().find(s2 => s2.start <= x + 1e-6) || lay[0];
      updateClip(d.id, { scene: s?.index ?? 0, offset: Math.round(Math.max(0, x - (s?.start || 0)) * 100) / 100 });
    }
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
  new ResizeObserver(() => { if (!root.hidden && !st.drag) render(); }).observe(scroll);

  /* ---------- playhead and narration playback ---------- */
  function movePlayhead() {
    if (st.pxs == null) return;
    const x = 80 + toPlanned(api.video.currentTime || 0) * st.pxs;
    head.style.left = x + 'px';
    if (!api.video.paused && (x < scroll.scrollLeft + 40 || x > scroll.scrollLeft + scroll.clientWidth - 40)) scroll.scrollLeft = x - 120;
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
  /** Keeps every narration clip in step with the video (positions as rendered). */
  function syncAudio() {
    const v = api.video, t = v.currentTime || 0, r = rendered();
    for (const c of clips()) {
      const a = st.audio.get(c.id);
      if (!a) continue;
      const start = clipStart(c, r), dur = clipInfo(c.id).duration || c.duration || 0;
      const inside = t >= start && t < start + dur;
      a.volume = clamp(c.gain ?? 1, 0, 1);
      a.playbackRate = v.playbackRate || 1;
      if (v.paused || v.hidden || !inside || st.muted) { if (!a.paused) a.pause(); if (inside) a.currentTime = t - start; continue; }
      if (Math.abs(a.currentTime - (t - start)) > 0.2) a.currentTime = t - start;
      if (a.paused) a.play().catch(() => {});
    }
  }
  for (const ev of ['play', 'pause', 'seeked', 'ratechange', 'emptied']) api.video.addEventListener(ev, () => { syncAudio(); movePlayhead(); });
  api.video.addEventListener('timeupdate', () => { syncAudio(); movePlayhead(); });
  (function tick() { if (!api.video.paused) movePlayhead(); requestAnimationFrame(tick); })();

  return { render, stopAudio, select };
}
