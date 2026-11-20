// Scene timeline under the preview, laid out like a video editor: a time ruler, a video track with
// one clip per scene (drag a clip's right edge to change that scene's speed, drag a pause block to
// change the hold after it), an overlay video track (e.g. a green-screen speaker, drawn over the
// preview and composited in at export) and an audio track for narration. Overlay videos with sound
// put that sound on the audio track as a linked clip: the two always move, cut, trim and delete
// together. Speeds and pauses are applied by re-rendering (engine render_child, no API call); clips
// and overlays are stored right away and played next to the silent preview.
import { convertFileSrc } from '@tauri-apps/api/core';

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const MIN_CLIP = 0.1;   // shortest clip after cropping or cutting, seconds
const PLACE = ['scene', 'offset', 'trim_start', 'length'];   // what linked items share
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
const r2 = v => Math.round(v * 100) / 100;
const fmt = s => (Math.round(s * 10) / 10).toString().replace('.', ',');
const fmtX = v => (Math.round(v * 100) / 100).toString().replace('.', ',') + '×';   // speeds: 0,75×
const fmtTime = s => `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0').replace('.', ',')}`;
const pick = (o, keys) => Object.fromEntries(keys.filter(k => k in o).map(k => [k, o[k]]));
const el = (tag, props = {}, ...kids) => { const e = Object.assign(document.createElement(tag), props); e.append(...kids); return e; };

/** Chroma key, the same formula as the export (engine audio.key_alpha): alpha from the distance to
    the key colour in the Cb/Cr plane, and the key's main channel capped on soft edges (spill). */
function keyImage(d, color, tol) {
  const hex = (color || '#00FF00').replace('#', '');
  const k = [0, 2, 4].map(i => parseInt(hex.slice(i, i + 2), 16) / 255);
  const kcb = -0.168736 * k[0] - 0.331264 * k[1] + 0.5 * k[2], kcr = 0.5 * k[0] - 0.418688 * k[1] - 0.081312 * k[2];
  const thr = 0.04 + tol * 0.3, ch = k.indexOf(Math.max(...k)), o1 = (ch + 1) % 3, o2 = (ch + 2) % 3;
  for (let i = 0; i < d.length; i += 4) {
    const r = d[i] / 255, g = d[i + 1] / 255, b = d[i + 2] / 255;
    const cb = -0.168736 * r - 0.331264 * g + 0.5 * b, cr = 0.5 * r - 0.418688 * g - 0.081312 * b;
    const a = clamp((Math.hypot(cb - kcb, cr - kcr) - thr) / 0.08, 0, 1);
    if (a < 1) d[i + ch] = Math.min(d[i + ch], Math.max(d[i + o1], d[i + o2]));
    d[i + 3] = a * 255;
  }
}

/**
 * api: { video, screen, esc, toast, getData() -> tweaks event, getPlan() -> pending {speeds, pauses} | null,
 *        setPlan(plan|null), getChanges() -> pending editor changes (Map id -> value),
 *        getSpeed() -> pending whole-video speed | null, record() -> undo snapshot before a change,
 *        undo(), redo(), editable() -> bool, sendMedia(clips, overlays), addAudio(scene, offset),
 *        addOverlay(scene, offset), seek(t) }
 */
export function createTimeline(root, api) {
  const st = { sel: null, picked: new Set(), pxs: null, drag: null, audio: new Map(), videos: new Map(),
               muted: false, preview: null, tool: 'select' };
  root.innerHTML = `
    <header class="tl-head">
      <button type="button" class="tl-play" title="Lejátszás / megállítás (szóköz)" aria-label="Lejátszás"><i></i></button>
      <span class="tl-clock">0:00,0</span>
      <h3 class="serif">Jelenetek és hang</h3>
      <span class="tl-sum"></span>
      <span class="tl-tools">
        <button type="button" class="ghost small tl-undo" title="Visszavonás (Ctrl+Z)" aria-label="Visszavonás">↶</button>
        <button type="button" class="ghost small tl-redo" title="Újra (Ctrl+Y vagy Ctrl+Shift+Z)" aria-label="Újra">↷</button>
        <button type="button" class="ghost small tl-blade" title="Vágóeszköz (C): kattints egy klipre ott, ahol el akarod vágni. V vagy Esc: vissza a kijelöléshez.">✂ Vágó</button>
        <button type="button" class="ghost small tl-cut" title="A kijelölt klipek elvágása a lejátszófejnél (S). Ha nincs kijelölés, minden klipet elvág, ami alatta van.">Vágás itt</button>
      </span>
      <label class="tl-zoom" title="Nagyítás"><span>−</span><input type="range" min="0" max="100" value="0" /><span>+</span></label>
      <button type="button" class="ghost small tl-mute" title="A hangsáv némítása az előnézetben">Hang: be</button>
      <button type="button" class="small tl-addv" title="Videó a fedősávra, pl. zöld hátteres előadó. A hangja a hangsávra kerül, hozzákötve.">+ Videó</button>
      <button type="button" class="small tl-add">+ Hang</button>
    </header>
    <p class="tl-note" hidden></p>
    <div class="tl-scroll">
      <div class="tl-canvas">
        <div class="tl-ruler"></div>
        <div class="tl-track tl-video"><span class="tl-tag">Jelenetek</span></div>
        <div class="tl-track tl-over"><span class="tl-tag">Fedővideó</span></div>
        <div class="tl-track tl-audio"><span class="tl-tag">Hang</span></div>
        <div class="tl-end" title="A videó vége"></div>
        <div class="tl-blade-line" hidden></div>
        <div class="tl-playhead"><i></i></div>
      </div>
    </div>
    <div class="tl-inspector"></div>`;
  const q = s => root.querySelector(s);
  const scroll = q('.tl-scroll'), canvas = q('.tl-canvas'), ruler = q('.tl-ruler');
  const vTrack = q('.tl-video'), oTrack = q('.tl-over'), aTrack = q('.tl-audio'), head = q('.tl-playhead'), endLine = q('.tl-end');
  const insp = q('.tl-inspector'), zoom = q('.tl-zoom input'), note = q('.tl-note'), bladeLine = q('.tl-blade-line');
  const playBtn = q('.tl-play'), clock = q('.tl-clock');
  // overlay videos are drawn on a canvas over the preview (keyed live, like the export)
  const layer = el('canvas', { className: 'ov-layer' });
  layer.setAttribute('aria-hidden', 'true');
  api.screen.append(layer);
  const scratch = document.createElement('canvas');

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

  /* ---------- clips (audio) and overlays (video) ---------- */
  const info = id => data().clips?.[id] || {};
  const fileDur = c => info(c.id).duration || c.duration || 0;
  const rawClips = () => data().plan?.clips || [];
  const rawOvs = () => data().plan?.overlays || [];
  /** An item with the drag / slider preview applied (a drag moves the linked partner too). */
  const live = c => (st.preview?.ids.includes(c.id) ? { ...c, ...st.preview.change } : c);
  const clips = () => rawClips().map(live);
  const overlays = () => rawOvs().map(live);
  const findRaw = id => rawClips().find(c => c.id === id) || rawOvs().find(o => o.id === id);
  const kindOf = id => (rawOvs().some(o => o.id === id) ? 'overlay' : 'clip');
  /** The item and its linked partner (an overlay video and its sound). */
  const group = id => { const it = findRaw(id); return it?.link && findRaw(it.link) ? [id, it.link] : [id]; };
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
  /** Scene + offset for an absolute timeline position (items stay with their scene). */
  function anchor(x, lay) {
    const s = [...lay].reverse().find(s2 => s2.start <= x + 1e-6) || lay[0];
    return { scene: s?.index ?? 0, offset: r2(Math.max(0, x - (s?.start || 0))) };
  }

  /** Sends both lists after mapping every item: fn(item) -> item | [items] | null (removed). */
  function commit(fn) {
    const map = arr => arr.flatMap(it => { const r = fn(it); return r == null ? [] : Array.isArray(r) ? r : [r]; });
    api.sendMedia(map(rawClips()), map(rawOvs()));
  }
  /** Change one item; its linked partner follows position and crop. */
  function updateItem(id, change) {
    const g = group(id), place = pick(change, PLACE);
    commit(it => (it.id === id ? { ...it, ...change } : g.includes(it.id) ? { ...it, ...place } : it));
  }
  function removeItems(ids) {
    const all = new Set(ids.flatMap(group));
    if (!all.size) return;
    api.record();
    for (const id of all) st.picked.delete(id);
    if (st.sel && all.has(st.sel.id)) st.sel = null;
    commit(it => (all.has(it.id) ? null : it));
  }
  /** Cuts the items (and their partners) at timeline time x into two pieces each. */
  function cutAt(ids, x) {
    const lay = planned(), all = new Set(ids.flatMap(group)), fresh = {};
    for (const id of all) fresh[id] = id.replace(/~[a-z0-9]+$/, '').slice(0, 60) + '~' + Math.random().toString(36).slice(2, 7);
    const cuts = [];
    for (const id of all) {
      const it = findRaw(id);
      const s = clipStart(it, lay), len = clipLen(it), into = x - s;
      if (into >= MIN_CLIP && into <= len - MIN_CLIP) cuts.push(id);
    }
    // a linked pair is cut only together
    const ok = new Set(cuts.filter(id => group(id).every(g => cuts.includes(g))));
    if (!ok.size) { api.toast('Itt nincs mit elvágni: állítsd a lejátszófejet (vagy kattints) egy klip belsejébe.'); return; }
    api.record();
    commit(it => {
      if (!ok.has(it.id)) return it;
      const s = clipStart(it, lay), len = clipLen(it), into = x - s;
      const left = { ...it, length: r2(into) };
      const right = { ...it, id: fresh[it.id], ...anchor(x, lay), trim_start: r2((it.trim_start || 0) + into), length: r2(len - into) };
      if (it.link) right.link = fresh[it.link];
      return [left, right];
    });
    // the right-hand pieces stay selected (one per linked pair)
    st.picked = new Set();
    for (const id of ok) if (!st.picked.has(fresh[findRaw(id)?.link])) st.picked.add(fresh[id]);
    st.sel = st.picked.size === 1 ? { type: kindOf([...st.picked][0]), id: [...st.picked][0] } : null;
    render();
  }
  function cutAtPlayhead() {
    if (!api.editable()) return;
    const x = toPlanned(api.video.currentTime || 0), lay = planned();
    let ids = [...st.picked];
    if (!ids.length) ids = [...clips(), ...overlays()].filter(c => { const s = clipStart(c, lay); return x > s && x < s + clipLen(c); }).map(c => c.id);
    if (!ids.length) { api.toast('Nincs klip a lejátszófej alatt. A jeleneteket a kód határozza meg, azokat nem lehet elvágni.'); return; }
    cutAt(ids, x);
  }

  /* ---------- drawing ---------- */
  function render() {
    const d = api.getData();
    root.hidden = !d || !sections().length;
    if (root.hidden) { stopAudio(); drawOverlays(); return; }
    const lay = planned();
    const itemEnd = Math.max(0, ...[...clips(), ...overlays()].map(c => clipStart(c, lay) + clipLen(c)));
    const span = Math.max(total(lay), itemEnd) + 1;
    const fit = Math.max(8, (scroll.clientWidth - 90) / span);
    if (!st.drag) st.pxs = fit * Math.pow(12, Number(zoom.value) / 100);   // keep the scale while dragging
    const px = t => 80 + t * st.pxs;
    canvas.style.width = Math.ceil(px(span) + 20) + 'px';
    const locked = !api.editable();
    root.classList.toggle('locked', locked);
    canvas.classList.toggle('blade', st.tool === 'blade' && !locked);
    q('.tl-blade').classList.toggle('on', st.tool === 'blade');
    // drop selections of items that are gone (undo, delete)
    for (const id of st.picked) if (!findRaw(id)) st.picked.delete(id);

    // ruler
    ruler.innerHTML = '';
    const step = [0.5, 1, 2, 5, 10, 15, 30, 60].find(s => s * st.pxs >= 56) || 120;
    for (let t = 0; t <= span; t += step) {
      ruler.append(el('span', { textContent: fmtTime(t).replace(/,0$/, '') }));
      ruler.lastChild.style.left = px(t) + 'px';
    }

    // scenes
    vTrack.querySelectorAll('.tl-clip, .tl-gap').forEach(e => e.remove());
    const saved = data().plan || { speeds: {}, pauses: {} }, deltas = timingDeltas();
    const g1 = api.getSpeed();
    lay.forEach((s, i) => {
      const sc = document.createElement('div');
      const changed = s.speed !== (saved.speeds[s.index] ?? 1) || deltas[s.index] || g1 != null;
      sc.className = 'tl-clip' + (st.sel?.type === 'scene' && st.sel.index === s.index ? ' sel' : '') + (changed ? ' changed' : '');
      sc.style.left = px(s.start) + 'px';
      sc.style.width = Math.max(6, s.dur * st.pxs) + 'px';
      sc.style.setProperty('--hue', String((i * 47) % 360));
      sc.title = `${s.name} – ${fmt(s.dur)} mp` + (s.speed !== 1 ? `, ${fmtX(s.speed)} sebesség` : '') +
        '\nKattints a beállításokhoz; a jobb szélét húzva gyorsíthatod vagy lassíthatod.';
      sc.innerHTML = `<b>${api.esc(s.name)}</b><small>${fmt(s.dur)} mp${s.speed !== 1 ? ' · ' + fmtX(s.speed) : ''}</small><i class="tl-grip"></i>`;
      sc.onpointerdown = e => {
        if (locked) return;
        if (st.tool === 'blade') { api.toast('A jelenetek a kódból jönnek, ezeket nem lehet elvágni; a hang- és videóklipeket igen.'); return; }
        if (e.target.classList.contains('tl-grip'))
          return startDrag(e, { kind: 'speed', index: s.index, base: s.base, x0: e.clientX, dur0: s.dur });
        st.picked.clear();
        select({ type: 'scene', index: s.index });
        api.seek(toVideo(s.start) + 0.01);
      };
      vTrack.append(sc);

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
          if (e.target.classList.contains('tl-grip'))
            return startDrag(e, { kind: 'pause', index: s.index, x0: e.clientX, p0: s.pause });
          select({ type: 'scene', index: s.index });
        };
      } else {
        const add = el('button', { type: 'button', className: 'tl-addgap', textContent: '+', title: 'Szünet beszúrása a jelenet után (1 mp)' });
        add.onclick = () => { if (!locked) { setPause(s.index, 1); select({ type: 'scene', index: s.index }); } };
        gap.append(add);
      }
      vTrack.append(gap);
    });

    drawItems(oTrack, overlays(), 'overlay', lay, px, locked);
    drawItems(aTrack, clips(), 'clip', lay, px, locked);

    endLine.style.left = px(total(lay)) + 'px';
    const pend = pendingLayout();
    q('.tl-sum').textContent = `${lay.length} jelenet · ${fmt(total(lay))} mp` + (pend ? ' (frissítés után)' : '');
    note.hidden = !locked && !pend;
    note.textContent = locked ? 'A szerkesztés most szünetel (renderelés fut, vagy egy régebbi változatot nézel).'
      : 'A jelenetek új hossza az „Előnézet frissítése” után kerül a videóba. A lejátszófej addig a régi videót követi.';
    q('.tl-mute').textContent = st.muted ? 'Hang: némítva' : 'Hang: be';
    q('.tl-cut').disabled = q('.tl-blade').disabled = locked;
    if (!st.drag) renderInspector(lay);
    movePlayhead();
    prepareMedia();
  }

  /** Audio clips or overlay videos on their track. */
  function drawItems(track, list, kind, lay, px, locked) {
    track.querySelectorAll('.tl-aclip, .tl-empty').forEach(e => e.remove());
    if (!list.length) {
      const e = el('button', { type: 'button', className: 'tl-empty', textContent: kind === 'clip'
        ? 'Ide jöhet a saját hangalámondásod: kattints, és válassz egy hangfájlt (MP3, WAV, M4A …)'
        : 'Ide jöhet egy fedővideó, pl. zöld hátteres előadó: kattints, és válassz egy videót (MP4, MOV, WEBM …)' });
      e.onclick = () => !locked && (kind === 'clip' ? addAudio() : addOverlay());
      track.append(e);
      return;
    }
    const selected = new Set([...st.picked].flatMap(group));
    for (const c of list) {
      const inf = info(c.id), len = clipLen(c), x = clipStart(c, lay);
      const cropped = (c.trim_start || 0) > 0 || (c.length > 0 && c.length < fileDur(c) - (c.trim_start || 0) - 1e-3);
      const it = document.createElement('div');
      it.className = 'tl-aclip' + (kind === 'overlay' ? ' tl-vclip' : '') + (selected.has(c.id) ? ' sel' : '') +
        (st.picked.has(c.id) ? ' primary' : '') + (inf.missing ? ' missing' : '') + (c.link ? ' linked' : '');
      it.style.left = px(x) + 'px';
      it.style.width = Math.max(8, len * st.pxs) + 'px';
      it.title = `${c.name} – ${fmt(len)} mp${cropped ? ` (vágva, az eredeti ${fmt(fileDur(c))} mp)` : ''}.\n` +
        (c.link ? (kind === 'clip' ? 'A fedővideó hangja: vele együtt mozog, vágódik és törlődik.\n' : 'A hangja a hangsávon van, vele együtt mozog, vágódik és törlődik.\n') : '') +
        'Húzd a helyére; a széleit húzva vághatod. Shift/Ctrl+kattintás: több kijelölése.';
      const label = (c.link ? '🔗 ' : '') + (inf.missing ? c.name + ' (hiányzik)' : c.name);
      if (kind === 'clip') it.append(el('canvas'));
      it.append(el('b', { textContent: label }));
      for (const side of ['l', 'r'])
        it.append(el('i', { className: 'tl-grip tl-crop ' + side, title: side === 'l' ? 'Húzd jobbra: az eleje levágódik' : 'Húzd balra: a vége levágódik' }));
      it.onpointerdown = e => {
        if (locked) return;
        if (st.tool === 'blade') {
          e.preventDefault();
          const t = timeAt(e);
          cutAt(st.picked.has(c.id) ? [...st.picked] : [c.id], t);
          return;
        }
        const side = e.target.classList.contains('tl-crop') ? (e.target.classList.contains('l') ? 'l' : 'r') : null;
        if (e.shiftKey || e.ctrlKey || e.metaKey) {
          if (st.picked.has(c.id)) st.picked.delete(c.id); else st.picked.add(c.id);
          st.sel = st.picked.size ? { type: kind, id: c.id } : null;
          render();
          return;
        }
        st.picked = new Set([c.id]);
        st.sel = { type: kind, id: c.id };
        render();
        startDrag(e, { kind: side ? 'crop' : 'clip', side, id: c.id, ids: group(c.id), x0: e.clientX, t0: x,
                       trim0: c.trim_start || 0, len0: len, file: fileDur(c), moved: false });
      };
      track.append(it);
      if (kind === 'clip') {
        const cv = it.querySelector('canvas');
        requestAnimationFrame(() => drawWave(cv, inf.peaks || [], c.gain ?? 1, fileDur(c), c.trim_start || 0, len));
      }
    }
  }
  const timeAt = e => Math.max(0, (e.clientX - canvas.getBoundingClientRect().left - 80) / st.pxs);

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

  /* ---------- inspector ---------- */
  const row = (label, ...kids) => el('div', { className: 'tl-i-row' }, ...(label ? [el('span', { textContent: label })] : []), ...kids);
  const small = text => el('small', { textContent: text });
  const btn = (text, fn, cls = 'ghost small') => { const b = el('button', { type: 'button', className: cls, textContent: text }); b.onclick = fn; return b; };
  const number = (props, fn) => { const n = el('input', { type: 'number', ...props }); n.onchange = () => fn(Number(n.value)); return n; };
  /** A slider that previews while dragged and records one undo step when released. */
  function slider(id, key, min, max, step, value, label) {
    const r = el('input', { type: 'range', min, max, step, value });
    const lab = small(label(value));
    r.oninput = () => { lab.textContent = label(Number(r.value)); st.preview = { ids: [id], change: { [key]: Number(r.value) } }; drawOverlays(); syncAudio(); };
    r.onchange = () => { st.preview = null; api.record(); updateItem(id, { [key]: Number(r.value) }); };
    return [r, lab];
  }

  function renderInspector(lay) {
    insp.innerHTML = '';
    const sel = st.sel;
    const picks = new Set([...st.picked].map(id => group(id).sort()[0]));   // a linked pair counts once
    if (picks.size > 1) {
      insp.append(el('div', { className: 'tl-i-title' }, el('b', { textContent: `${picks.size} klip kijelölve` }),
        small('S vagy „Vágás itt”: mindet elvágja a lejátszófejnél · Delete: törlés')),
        row(null, btn('Vágás a lejátszófejnél', cutAtPlayhead), btn('Törlés', () => removeItems([...st.picked]), 'ghost small danger')));
      return;
    }
    if (!sel) {
      insp.innerHTML = '<p class="hint">Kattints egy jelenetre a sebességéhez és az utána következő szünethez, vagy egy klipre. ' +
        'A jelenet jobb szélét húzva gyorsíthatsz/lassíthatsz, a „+” jellel szünetet szúrhatsz be, a klipek széleit húzva vághatsz. ' +
        'Vágás: ✂ Vágó (C), vagy a lejátszófejnél az S billentyű. Több klip: Shift+kattintás.</p>';
      return;
    }
    if (sel.type === 'scene') return sceneInspector(lay, sel);
    const c = (sel.type === 'overlay' ? overlays() : clips()).find(x => x.id === sel.id);
    if (!c) { st.sel = null; return renderInspector(lay); }
    const len = clipLen(c), s = lay.find(x => x.index === c.scene) || lay.at(-1);
    insp.append(el('div', { className: 'tl-i-title' }, el('b', { textContent: c.name }),
      small(`${fmt(len)} mp, kezdete ${fmtTime(clipStart(c, lay))} – „${s?.name || ''}” jelenet ${fmt(c.offset)}. másodpercében` +
        (c.link ? (sel.type === 'clip' ? ' · a fedővideó hangja, vele együtt mozog' : ' · a hangja a hangsávon, vele együtt mozog') : ''))));
    if (sel.type === 'clip') {
      const [vol, lab] = slider(c.id, 'gain', 0, 2, 0.05, c.gain ?? 1, v => Math.round(v * 100) + '%');
      insp.append(row('Hangerő', vol, lab));
    } else {
      overlayRows(c);
    }
    insp.append(cropRow(c, len));
    insp.append(row(null,
      btn('Igazítás a jelenet elejére', () => { api.record(); updateItem(c.id, { offset: 0 }); }),
      Object.assign(btn('Vágás visszaállítása', () => { api.record(); updateItem(c.id, { trim_start: 0, length: 0 }); }),
        { disabled: !(c.trim_start > 0 || c.length > 0) }),
      btn('Vágás a lejátszófejnél', cutAtPlayhead),
      Object.assign(btn('Törlés', () => removeItems([c.id]), 'ghost small danger'),
        { title: c.link ? 'A hozzá kötött hanggal / videóval együtt (visszavonható)' : 'Eltávolítás az idővonalról (visszavonható)' })));
  }

  function cropRow(c, len) {
    const full = fileDur(c);
    const from = number({ min: 0, max: Math.max(0, full - MIN_CLIP), step: 0.1, value: r2(c.trim_start || 0), title: 'Ennyi másodperc marad le a fájl elejéről' }, v => {
      const t = clamp(v || 0, 0, Math.max(0, full - MIN_CLIP));
      api.record(); updateItem(c.id, { trim_start: t, length: Math.min(len, full - t) });
    });
    const lenIn = number({ min: MIN_CLIP, max: full, step: 0.1, value: r2(len), title: 'Ennyi másodperc látszik / szól belőle' }, v => {
      api.record(); updateItem(c.id, { length: clamp(v || len, MIN_CLIP, full - (c.trim_start || 0)) });
    });
    return row('Vágás', small('eleje'), from, small('mp-től, hossza'), lenIn, small(`mp (a fájl ${fmt(full)} mp)`));
  }

  function overlayRows(o) {
    const corners = [['Bal fent', 0.18, 0.25], ['Jobb fent', 0.82, 0.25], ['Középen', 0.5, 0.5], ['Bal lent', 0.18, 0.72], ['Jobb lent', 0.82, 0.72]];
    const seg = el('div', { className: 'seg' });
    for (const [name, x, y] of corners) {
      const b = btn(name, () => { api.record(); updateItem(o.id, { x, y }); }, Math.abs(o.x - x) < 0.01 && Math.abs(o.y - y) < 0.01 ? 'on' : '');
      seg.append(b);
    }
    const [w, wl] = slider(o.id, 'w', 0.1, 1, 0.01, o.w, v => Math.round(v * 100) + '% szélesség');
    const [x, xl] = slider(o.id, 'x', 0, 1, 0.005, o.x, v => 'vízszintes ' + Math.round(v * 100) + '%');
    const [y, yl] = slider(o.id, 'y', 0, 1, 0.005, o.y, v => 'függőleges ' + Math.round(v * 100) + '%');
    const key = el('label', { className: 'tl-check' }, el('input', { type: 'checkbox', checked: !!o.key }), document.createTextNode('Háttér eltávolítása (zöld/kék háttér)'));
    key.querySelector('input').onchange = e => { api.record(); updateItem(o.id, { key: e.target.checked }); };
    const color = el('input', { type: 'color', value: o.key_color || '#00FF00', title: 'Az eltávolítandó háttér színe' });
    color.onchange = () => { api.record(); updateItem(o.id, { key_color: color.value.toUpperCase() }); };
    const sample = btn('Szín a sarokból', () => {
      const v = st.videos.get(o.id);
      if (!v || v.readyState < 2) { api.toast('A videó még nem töltődött be.'); return; }
      scratch.width = 8; scratch.height = 8;
      const g = scratch.getContext('2d', { willReadFrequently: true });
      g.drawImage(v, 0, 0, Math.max(1, v.videoWidth / 20), Math.max(1, v.videoHeight / 20), 0, 0, 8, 8);
      const p = g.getImageData(2, 2, 1, 1).data;
      const hex = '#' + [p[0], p[1], p[2]].map(n => n.toString(16).padStart(2, '0')).join('').toUpperCase();
      api.record(); updateItem(o.id, { key: true, key_color: hex });
    });
    sample.title = 'A videó bal felső sarkának színét veszi háttérszínnek';
    const [tol, tl] = slider(o.id, 'key_tol', 0, 1, 0.01, o.key_tol ?? 0.35, v => 'tűrés ' + Math.round(v * 100) + '%');
    insp.append(row('Hely', seg), row('Méret', w, wl), row('Pozíció', x, xl, y, yl),
      row('Kulcsolás', key, color, sample, tol, tl),
      el('p', { className: 'hint', textContent: 'Kijelölt fedővideót a képen húzva is áthelyezhetsz. A végső videóba pontosan így kerül bele.' }));
  }

  function sceneInspector(lay, sel) {
    const s = lay.find(x => x.index === sel.index);
    if (!s) { st.sel = null; return renderInspector(lay); }
    insp.innerHTML = `<div class="tl-i-title"><b>${api.esc(s.name)}</b><small>${fmt(s.base)} mp alapsebességgel → most ${fmt(s.dur)} mp</small></div>`;
    const seg = el('div', { className: 'seg' });
    for (const v of SPEEDS) seg.append(btn(fmtX(v), () => setSpeed(s.index, v), Math.abs(v - s.speed) < 1e-6 ? 'on' : ''));
    const num = number({ min: 0.25, max: 4, step: 0.05, value: r2(s.speed), title: 'Egyedi sebesség (0,25–4×)' }, v => v && setSpeed(s.index, clamp(v, 0.25, 4)));
    // length and speed are the same setting seen from two sides: either one updates the other
    const lenIn = number({ min: r2(s.base / 4), max: r2(s.base * 4), step: 0.1, value: r2(s.dur) }, v => { if (v > 0) setSpeed(s.index, s.base / v); });
    const pn = number({ min: 0, max: 60, step: 0.25, value: s.pause }, v => setPause(s.index, clamp(v || 0, 0, 60)));
    const play = btn('▶ Lejátszás innen', () => { api.seek(toVideo(s.start) + 0.01); api.video.play().catch(() => {}); });
    insp.append(row('Sebesség', seg, num),
      row('Hossz', lenIn, small(`mp – a sebesség ehhez igazodik (${fmt(s.base / 4)}–${fmt(s.base * 4)} mp)`)),
      row('Szünet utána', pn, small('mp – az utolsó kép ennyi ideig áll')),
      row(null, play, btn('+ Hang ehhez a jelenethez', () => addAudio(s.index, 0)), btn('+ Videó ehhez a jelenethez', () => addOverlay(s.index, 0))));
  }

  function select(sel) { st.sel = sel; render(); }

  /* ---------- edits ---------- */
  function setSpeed(index, v, record = true) {
    const p = plan();
    v = r2(clamp(v, 0.25, 4));
    if (record) api.record();
    if (Math.abs(v - 1) < 1e-6) delete p.speeds[index]; else p.speeds[index] = v;
    commitPlan(p);
  }
  function setPause(index, v, record = true) {
    const p = plan();
    v = r2(clamp(v, 0, 60));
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
  function here(scene, offset) {
    if (scene != null) return [scene, r2(offset || 0)];
    const a = anchor(toPlanned(api.video.currentTime || 0), planned());   // at the playhead
    return [a.scene, a.offset];
  }
  function addAudio(scene, offset) { if (api.editable()) api.addAudio(...here(scene, offset)); }
  function addOverlay(scene, offset) { if (api.editable()) api.addOverlay(...here(scene, offset)); }

  function startDrag(e, d) {
    e.preventDefault();
    st.drag = d;
    document.body.classList.add('tl-dragging');
  }
  window.addEventListener('pointermove', e => {
    const d = st.drag;
    if (!d) {
      if (st.tool === 'blade' && canvas.contains(e.target) && e.target.closest('.tl-aclip')) {
        bladeLine.hidden = false;
        bladeLine.style.left = (80 + timeAt(e) * st.pxs) + 'px';
      } else bladeLine.hidden = true;
      return;
    }
    const dt = (e.clientX - d.x0) / st.pxs;
    if (!d.moved && Math.abs(e.clientX - d.x0) > 3) { d.moved = true; api.record(); }   // one undo step per drag
    if (!d.moved) return;
    if (d.kind === 'speed') {
      const dur = Math.max(0.05, d.dur0 + dt);
      const p = plan(), v = Math.round(clamp(d.base / dur, 0.25, 4) * 20) / 20;
      if (Math.abs(v - 1) < 1e-6) delete p.speeds[d.index]; else p.speeds[d.index] = v;
      commitPlan(p);
    } else if (d.kind === 'pause') {
      const p = plan(), v = Math.round(clamp(d.p0 + dt, 0, 60) * 4) / 4;
      if (v <= 0) delete p.pauses[d.index]; else p.pauses[d.index] = v;
      commitPlan(p);
    } else if (d.kind === 'stage') {
      const r = layer.getBoundingClientRect();
      st.preview = { ids: [d.id], change: { x: r2(clamp(d.ox + (e.clientX - d.sx) / r.width, -0.2, 1.2) * 1000) / 1000,
                                           y: r2(clamp(d.oy + (e.clientY - d.sy) / r.height, -0.2, 1.2) * 1000) / 1000 } };
      drawOverlays();
    } else {
      st.preview = { ids: d.ids, change: dragResult(d, dt) };
      render();
    }
  });
  /** New position / crop of a clip being dragged by dt seconds. */
  function dragResult(d, dt) {
    if (d.kind === 'clip') return { abs: Math.max(0, d.t0 + dt) };
    if (d.side === 'r') return { abs: d.t0, length: r2(clamp(d.len0 + dt, MIN_CLIP, d.file - d.trim0)) };
    // left edge: the start of the sound moves with the edge, so the rest stays where it was
    const shift = clamp(dt, Math.max(-d.trim0, -d.t0), d.len0 - MIN_CLIP);
    return { abs: d.t0 + shift, trim_start: r2(d.trim0 + shift), length: r2(d.len0 - shift) };
  }
  window.addEventListener('pointerup', e => {
    const d = st.drag;
    if (!d) return;
    const prev = st.preview;
    st.drag = null; st.preview = null;
    document.body.classList.remove('tl-dragging');
    if (d.kind === 'stage' && d.moved && prev) updateItem(d.id, prev.change);
    else if ((d.kind === 'clip' || d.kind === 'crop') && d.moved) {
      const { abs, ...rest } = dragResult(d, (e.clientX - d.x0) / st.pxs);
      updateItem(d.id, { ...anchor(abs, planned()), ...rest });
    }
    render();
  });

  // drag the selected overlay on the preview itself
  api.screen.addEventListener('pointerdown', e => {
    if (st.sel?.type !== 'overlay' || !api.editable() || st.drag) return;
    const o = overlays().find(x => x.id === st.sel.id), box = o && overlayBox(o);
    if (!box) return;
    const r = layer.getBoundingClientRect(), x = e.clientX - r.left, y = e.clientY - r.top;
    if (x < box.x || x > box.x + box.w || y < box.y || y > box.y + box.h) return;
    e.stopPropagation();
    startDrag(e, { kind: 'stage', id: o.id, sx: e.clientX, sy: e.clientY, ox: o.x, oy: o.y, x0: e.clientX, moved: false });
  }, true);

  // ruler: click or drag to seek
  ruler.onpointerdown = e => {
    const seekAt = ev => api.seek(toVideo(timeAt(ev)));
    seekAt(e);
    const mv = ev => seekAt(ev);
    const up = () => { window.removeEventListener('pointermove', mv); window.removeEventListener('pointerup', up); };
    window.addEventListener('pointermove', mv); window.addEventListener('pointerup', up);
  };
  zoom.oninput = () => render();
  q('.tl-add').onclick = () => addAudio(st.sel?.type === 'scene' ? st.sel.index : null, 0);
  q('.tl-addv').onclick = () => addOverlay(st.sel?.type === 'scene' ? st.sel.index : null, 0);
  q('.tl-mute').onclick = () => { st.muted = !st.muted; syncAudio(); render(); };
  q('.tl-undo').onclick = () => api.undo();
  q('.tl-redo').onclick = () => api.redo();
  q('.tl-blade').onclick = () => setTool(st.tool === 'blade' ? 'select' : 'blade');
  q('.tl-cut').onclick = () => cutAtPlayhead();
  playBtn.onclick = () => togglePlay();
  new ResizeObserver(() => { if (!root.hidden && !st.drag) render(); }).observe(scroll);

  function setTool(t) { st.tool = t; bladeLine.hidden = true; render(); }
  /** Keys while the timeline is on screen (not typing): S cut, C/B blade, V/Esc select, Delete. */
  function handleKey(e) {
    if (root.hidden || !api.editable()) return false;
    const k = e.key.toLowerCase();
    if (k === 's') { cutAtPlayhead(); return true; }
    if (k === 'c' || k === 'b') { setTool(st.tool === 'blade' ? 'select' : 'blade'); return true; }
    if ((k === 'v' || k === 'escape') && st.tool === 'blade') { setTool('select'); return true; }
    if ((k === 'delete' || k === 'backspace') && st.picked.size) { removeItems([...st.picked]); return true; }
    return false;
  }
  function setHistory(canUndo, canRedo) { q('.tl-undo').disabled = !canUndo; q('.tl-redo').disabled = !canRedo; }

  /* ---------- playback, playhead, narration and overlays ---------- */
  function togglePlay() {
    const v = api.video;
    if (v.hidden || !v.src) return;
    if (v.paused || v.ended) v.play().catch(() => {}); else v.pause();
  }
  function movePlayhead() {
    const v = api.video, playing = !(v.paused || v.ended);
    playBtn.classList.toggle('on', playing);
    playBtn.setAttribute('aria-label', playing ? 'Megállítás' : 'Lejátszás');
    clock.textContent = fmtTime(v.currentTime || 0);
    if (st.pxs == null) return;
    const x = 80 + toPlanned(v.currentTime || 0) * st.pxs;
    head.style.left = x + 'px';
    if (playing && (x < scroll.scrollLeft + 40 || x > scroll.scrollLeft + scroll.clientWidth - 40)) scroll.scrollLeft = x - 120;
  }
  function prepareMedia() {
    const want = new Set(), wantV = new Set();
    for (const c of clips()) {
      const inf = info(c.id);
      if (!inf.url || inf.missing) continue;
      want.add(c.id);
      if (!st.audio.has(c.id)) {
        const a = new Audio(convertFileSrc(inf.url));
        a.preload = 'auto';
        st.audio.set(c.id, a);
      }
    }
    for (const o of overlays()) {
      const inf = info(o.id);
      if (!inf.url || inf.missing) continue;
      wantV.add(o.id);
      if (!st.videos.has(o.id)) {
        const v = document.createElement('video');
        Object.assign(v, { muted: true, playsInline: true, preload: 'auto', src: convertFileSrc(inf.url) });
        v.addEventListener('seeked', () => drawOverlays());
        v.addEventListener('loadeddata', () => drawOverlays());
        st.videos.set(o.id, v);
      }
    }
    for (const [id, a] of st.audio) if (!want.has(id)) { a.pause(); st.audio.delete(id); }
    for (const [id, v] of st.videos) if (!wantV.has(id)) { v.pause(); v.removeAttribute('src'); v.load(); st.videos.delete(id); }
    syncAudio();
  }
  function stopAudio() {
    for (const a of st.audio.values()) a.pause();
    for (const v of st.videos.values()) v.pause();
  }
  /** Keeps every clip and overlay video in step with the preview (positions as rendered, crop applied). */
  function syncAudio() {
    const v = api.video, t = v.currentTime || 0, r = rendered();
    const step = (media, c, isVideo) => {
      const start = clipStart({ ...c, abs: null }, r), len = clipLen(c), trim = c.trim_start || 0;
      const inside = t >= start && t < start + len;
      const want = trim + (t - start);
      if (!isVideo) media.volume = clamp(c.gain ?? 1, 0, 1);
      media.playbackRate = v.playbackRate || 1;
      if (v.paused || v.hidden || !inside || (!isVideo && st.muted)) {
        if (!media.paused) media.pause();
        if (inside && Math.abs(media.currentTime - want) > 0.03) media.currentTime = want;
        return;
      }
      if (Math.abs(media.currentTime - want) > 0.2) media.currentTime = want;
      if (media.paused) media.play().catch(() => {});
    };
    for (const c of clips()) { const a = st.audio.get(c.id); if (a) step(a, c, false); }
    for (const o of overlays()) { const ov = st.videos.get(o.id); if (ov) step(ov, o, true); }
  }

  /** Where the preview video's picture is inside the screen box (the video is letterboxed). */
  function pictureRect() {
    const v = api.video;
    if (v.hidden || !v.videoWidth) return null;
    const r = v.getBoundingClientRect(), p = api.screen.getBoundingClientRect();
    const s = Math.min(r.width / v.videoWidth, r.height / v.videoHeight);
    const w = v.videoWidth * s, h = v.videoHeight * s;
    return { left: r.left - p.left + (r.width - w) / 2, top: r.top - p.top + (r.height - h) / 2, w, h };
  }
  /** An overlay's box on the layer, in CSS pixels. */
  function overlayBox(o) {
    const ov = st.videos.get(o.id), W = layer.clientWidth, H = layer.clientHeight;
    if (!ov || !ov.videoWidth || !W) return null;
    const w = o.w * W, h = w * ov.videoHeight / ov.videoWidth;
    return { x: o.x * W - w / 2, y: o.y * H - h / 2, w, h };
  }
  function drawOverlays() {
    const pr = pictureRect(), list = root.hidden ? [] : overlays();
    if (!pr || !list.length) { layer.hidden = true; return; }
    layer.hidden = false;
    Object.assign(layer.style, { left: pr.left + 'px', top: pr.top + 'px', width: pr.w + 'px', height: pr.h + 'px' });
    const dpr = window.devicePixelRatio || 1, W = Math.round(pr.w * dpr), H = Math.round(pr.h * dpr);
    if (layer.width !== W || layer.height !== H) { layer.width = W; layer.height = H; }
    const g = layer.getContext('2d');
    g.clearRect(0, 0, W, H);
    const t = api.video.currentTime || 0, r = rendered();
    for (const o of list) {
      const start = clipStart({ ...o, abs: null }, r);
      const v = st.videos.get(o.id), box = overlayBox(o);
      const selected = st.sel?.type === 'overlay' && st.sel.id === o.id;
      if (!v || !box || v.readyState < 2 || !(t >= start && t < start + clipLen(o))) {
        if (selected && box) { g.setLineDash([6, 4]); g.strokeStyle = 'rgba(255,122,110,.5)'; g.strokeRect(box.x * dpr, box.y * dpr, box.w * dpr, box.h * dpr); }
        continue;
      }
      const bw = Math.max(1, Math.round(box.w * dpr)), bh = Math.max(1, Math.round(box.h * dpr));
      if (o.key) {
        scratch.width = bw; scratch.height = bh;
        const sg = scratch.getContext('2d', { willReadFrequently: true });
        sg.drawImage(v, 0, 0, bw, bh);
        const img = sg.getImageData(0, 0, bw, bh);
        keyImage(img.data, o.key_color, o.key_tol ?? 0.35);
        sg.putImageData(img, 0, 0);
        g.drawImage(scratch, Math.round(box.x * dpr), Math.round(box.y * dpr));
      } else {
        g.drawImage(v, box.x * dpr, box.y * dpr, bw, bh);
      }
      if (selected) { g.setLineDash([6, 4]); g.strokeStyle = '#ff7a6e'; g.lineWidth = 1.5 * dpr; g.strokeRect(box.x * dpr, box.y * dpr, bw, bh); }
    }
  }

  for (const ev of ['play', 'pause', 'seeked', 'ratechange', 'emptied', 'ended', 'loadeddata']) api.video.addEventListener(ev, () => { syncAudio(); movePlayhead(); drawOverlays(); });
  api.video.addEventListener('timeupdate', () => { syncAudio(); movePlayhead(); });
  (function tick() {
    if (!api.video.paused) { movePlayhead(); if (st.videos.size) drawOverlays(); }
    requestAnimationFrame(tick);
  })();
  new ResizeObserver(() => drawOverlays()).observe(api.screen);

  return { render, stopAudio, select, togglePlay, handleKey, setHistory };
}
