// Manim AI – the window.
// Talks to the Rust side through `invoke` (setup, keychain, engine process) and receives
// the Python engine's events as `agent-event`. See engine/manim_agent/bridge.py for the protocol.
import './style.css';
import { invoke, convertFileSrc } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { marked } from 'marked';
import { checkForUpdate, openLink, APP_VERSION } from './updates.js';
import { createTimeline } from './timeline.js';
import APP_ICON from '../src-tauri/icons/128x128.png?inline';

const $ = s => document.querySelector(s);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
marked.use({ renderer: { html: t => esc(t.raw ?? t.text ?? '') } });   // never render raw HTML from the model

const LS_MODEL = 'manimai.model', LS_LAST = 'manimai.lastProject', LS_ASPECT = 'manimai.aspect', LS_MODE = 'manimai.mode', LS_OPTS = 'manimai.options', LS_COLORS = 'manimai.colors';
const MODELS = { 'claude-sonnet-5-5': 'Claude Sonnet 5.5', 'claude-opus-5-5': 'Claude Opus 5.5' };
const EXAMPLES = [
  'A derivált mint az érintő meredeksége, egy mozgó ponttal az x² grafikonján',
  'A Pitagorasz-tétel szemléletes bizonyítása átdarabolással',
  'Négyszögjel közelítése Fourier-sorral, tagonként',
  'Az egységkör és a szinuszfüggvény kapcsolata',
];

// Colour themes per project; same values as engine config.THEMES. "settings" = the style from Settings.
const THEMES = {
  settings: { name: 'Beállítások szerint' },
  dark: { name: 'Sötét', background: '#000000', text_color: '#FFFFFF', palette: ['#58C4DD', '#F7D96F', '#FC6255'] },
  board: { name: 'Krétatábla', background: '#1F3A2E', text_color: '#F2F2EC', palette: ['#9CDCEB', '#F7D96F', '#FF8080'] },
  light: { name: 'Világos', background: '#FFFFFF', text_color: '#1A1E26', palette: ['#236B8E', '#C78D46', '#CF5044'] },
  paper: { name: 'Papír', background: '#F5F0E6', text_color: '#2B2B2B', palette: ['#236B8E', '#699C52', '#CF5044'] },
};
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
function loadOpts() {   // older versions also stored an audience level; the audience is now fixed
  try { const o = JSON.parse(localStorage.getItem(LS_OPTS) || '{}') || {}; delete o.level; return o; } catch { return {}; }
}
function loadColors() {
  try { const c = JSON.parse(localStorage.getItem(LS_COLORS) || 'null'); return c?.palette ? c : null; } catch { return null; }
}
// the five colours the user can set per project (engine config.clean_colors)
const PAL_FIELDS = [['background', 'Háttér'], ['text_color', 'Szöveg'], [0, 'Fő objektumok'], [1, 'Másodlagos'], [2, 'Kiemelés']];

const state = {
  model: localStorage.getItem(LS_MODEL) || 'claude-sonnet-5-5',
  project: null,          // {id, title, path, versions, latest_video}
  versions: [],
  viewing: null,          // version number shown in the player
  busy: false,
  bubble: null,           // assistant message being streamed: {el, text}
  pendingFirst: null,     // first message of a new project, sent once it is open
  exportPath: null,
  newAspect: localStorage.getItem(LS_ASPECT) || '16:9',   // chosen on the empty screen for the next project
  newMode: localStorage.getItem(LS_MODE) || 'explain',     // explain = full explanation, clean = animation only
  newOpts: loadOpts(),     // start-screen choices for the next project: length, pace, theme
  newColors: loadColors(), // own colours edited on the start screen (null = the theme's)
  style: null,
  // manual editor: data = last "tweaks" event; changes = id -> new value; theme/speed/colors/plan =
  // pending project changes (colors {} = back to the theme's colours; plan = scene speeds and pauses)
  ed: { data: null, tab: 'text', changes: new Map(), theme: null, speed: null, colors: null, plan: null },
  pid: null,            // engine process; events from an older one are ignored
  env: null,
};

/* ------------------------------------------------------------------ helpers */
function toast(text, ms = 4200) {
  const t = $('#toast');
  t.textContent = text; t.hidden = false;
  clearTimeout(toast.t); toast.t = setTimeout(() => (t.hidden = true), ms);
}
const send = msg => invoke('agent_send', { msg }).catch(e => {
  if (String(e).startsWith('not_running')) engineDown(); else toast(String(e));
});
const videoUrl = path => convertFileSrc(path) + '?t=' + Date.now();   // bust cache after re-renders

/* ------------------------------------------------------------------ setup */
async function boot() {
  $('#ver').textContent = 'v' + APP_VERSION;
  $('#logo').src = APP_ICON;
  if (!window.__TAURI_INTERNALS__) { document.body.innerHTML = '<p style="padding:24px">Ez az oldal a Manim AI asztali alkalmazásban fut.</p>'; return; }
  await listen('setup-progress', e => onSetupProgress(e.payload));
  await listen('agent-event', e => onEvent(e.payload));
  state.env = await invoke('env_status');
  if (state.env.ready) return afterEnv();
  showSetup();
  if (state.env.engine_outdated) {     // app was updated: refresh the engine without asking
    $('#setupLead').textContent = 'Frissült az alkalmazás – frissítem a motort is. Ez csak egy-két perc.';
    for (const s of ['python', 'tex']) document.querySelector(`[data-step="${s}"]`).classList.add('done');
    runInstall(false);
  }
}

function showSetup() {
  $('#setup').hidden = false; $('#app').hidden = true;
  $('#setupInstall').hidden = false; $('#setupKey').hidden = true;
}

/* Overall install progress. Only the LaTeX step reports a real percentage; the others creep
   forward with time (never past 95 % of their share) so the bar always moves while work is going on. */
const SETUP_STEPS = { python: [10, 40], packages: [30, 120], tex: [50, 300], test: [10, 40] };   // weight, typical seconds
const setupRun = { pct: {}, since: {}, timer: null };
function paintSetup() {
  let total = 0;
  for (const [step, [w, typical]] of Object.entries(SETUP_STEPS)) {
    const li = document.querySelector(`[data-step="${step}"]`);
    if (li.classList.contains('done')) total += w;
    else if (li.classList.contains('running')) {
      const real = setupRun.pct[step];
      const guess = 95 * (1 - Math.exp(-(Date.now() - (setupRun.since[step] ||= Date.now())) / 1000 / typical));
      total += w * Math.min(99, real ?? guess) / 100;
    }
  }
  const pct = Math.min(100, Math.floor(total));
  $('#setupProgress i').style.width = pct + '%';
  $('#setupProgress .pbar').setAttribute('aria-valuenow', String(pct));
  $('#setupPct').textContent = pct + '%';
}
function setupProgressShow(on) {
  $('#setupProgress').hidden = !on;
  clearInterval(setupRun.timer);
  if (on) { setupRun.pct = {}; setupRun.since = {}; paintSetup(); setupRun.timer = setInterval(paintSetup, 500); }
}

async function runInstall(full) {
  setupProgressShow(true);
  $('#btnInstall').disabled = true;
  $('#btnInstall').textContent = 'Telepítés folyamatban…';
  $('#setupStatus').classList.remove('err');
  $('#setupStatus').textContent = 'Telepítés folyamatban – nyugodtan hagyd futni.';
  try {
    await invoke('env_install', { full });
    state.env = await invoke('env_status');
    document.querySelectorAll('.steps li').forEach(li => li.classList.add('done'));
    paintSetup(); clearInterval(setupRun.timer);
    $('#setupStatus').textContent = 'Kész!';
    afterEnv();
  } catch (e) {
    $('#setupStatus').classList.add('err');
    $('#setupStatus').textContent = 'Nem sikerült: ' + String(e).split('\n')[0] + '\nNézd meg a Részleteket, ellenőrizd az internetkapcsolatot, majd próbáld újra.';
    $('#btnInstall').textContent = 'Újrapróbálás';
    clearInterval(setupRun.timer);
    $('#btnInstall').disabled = false;
  }
}

function onSetupProgress(p) {
  const li = document.querySelector(`[data-step="${p.step}"]`);
  const log = $('#setupLog');
  if (p.msg) { log.textContent += p.msg + '\n'; if (log.textContent.length > 60000) log.textContent = log.textContent.slice(-40000); log.scrollTop = log.scrollHeight; }
  if (!li) return;
  if (p.state === 'running' || p.state === 'log') {
    li.classList.add('running');
    if (p.state === 'running' && p.msg) $('#setupStatus').textContent = p.msg;
    const bar = li.querySelector('.bar');
    if (bar && p.pct != null) { bar.hidden = false; bar.querySelector('i').style.width = p.pct + '%'; }
    if (p.pct != null) setupRun.pct[p.step] = p.pct;
  }
  if (p.state === 'done') { li.classList.remove('running'); li.classList.add('done'); li.querySelector('.bar')?.setAttribute('hidden', ''); }
  if (p.state === 'error') li.classList.add('error');
  paintSetup();
}

async function afterEnv() {
  if (!(await invoke('has_api_key'))) {
    showSetup();
    $('#setupInstall').hidden = true; $('#setupKey').hidden = false;
    $('#keyInput').focus();
    return;
  }
  $('#setup').hidden = true; $('#app').hidden = false;
  if (!state.project) showEmpty();
  startEngine();
  checkForUpdate().then(u => {
    if (!u) return;
    const box = $('#update');
    box.innerHTML = `${esc(u.message || 'Új verzió érhető el')} <b>v${esc(u.version)}</b><button class="small">Letöltés</button>`;
    box.querySelector('button').onclick = () => openLink(u.url);
    box.hidden = false;
  });
}

/** Checks the key against the API before saving it, so typos are caught right away. */
async function verifyKey(key) {
  const r = await fetch('https://api.anthropic.com/v1/models?limit=1', {
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' },
  }).catch(() => null);
  if (!r) return 'Nem érem el az Anthropic szerverét. Van internetkapcsolat?';
  if (r.status === 401) return 'Ez a kulcs nem érvényes. Másold be újra a console.anthropic.com oldalról.';
  if (r.status === 403) return 'A kulcs érvényes, de nincs jogosultsága. Nézd meg a fiókod beállításait.';
  return null;   // other statuses (rate limits etc.) don't mean the key is wrong
}

async function saveKey(input, statusEl) {
  const key = input.value.trim();
  if (!key) return false;
  statusEl.classList.remove('err'); statusEl.textContent = 'Kulcs ellenőrzése…';
  const problem = await verifyKey(key);
  if (problem) { statusEl.classList.add('err'); statusEl.textContent = problem; return false; }
  await invoke('set_api_key', { key });
  input.value = ''; statusEl.textContent = 'Elmentve.';
  return true;
}

/* ------------------------------------------------------------------ engine */
async function startEngine() {
  $('#modelLabel').textContent = MODELS[state.model] || state.model;
  try {
    state.pid = await invoke('agent_start', { model: state.model });
  } catch (e) {
    if (e === 'no_api_key') return afterEnv();
    if (e === 'env_not_ready') { showSetup(); return; }
    toast('A motor nem indult el: ' + e, 8000);
  }
}

function engineDown() {
  setBusy(false);
  activity('A motor leállt.', 'err', 'Újraindítás', startEngine);
}

function onEvent(ev) {
  switch (ev.type) {
    case 'ready':
      if (ev.engine_version !== APP_VERSION) {
        activity(`A háttérmotor régi verziója fut (${ev.engine_version || '?'}, az alkalmazás v${APP_VERSION}). Telepítsd újra a környezetet.`, 'err', 'Újratelepítés', () => $('#btnRepair').click());
      }
      send({ cmd: 'list' });
      send({ cmd: 'get_style' });     // the start screen previews the colours from Settings
      if (state.project) send({ cmd: 'open', project: state.project.path });
      else if (localStorage.getItem(LS_LAST)) send({ cmd: 'open', project: localStorage.getItem(LS_LAST) });
      break;
    case 'projects': renderProjects(ev.items); break;
    case 'project_deleted':
      if (ev.was_open) { startNewProject(); }
      if (localStorage.getItem(LS_LAST) === ev.project) localStorage.removeItem(LS_LAST);
      toast('A projekt törölve. A mappája: ' + ev.moved_to, 6000);
      break;
    case 'opened': onOpened(ev); break;
    case 'busy': setBusy(ev.busy); break;
    case 'text_delta': if (live?.thinking) clearLive(); streamText(ev.text); break;
    case 'tool_start':
      endBubble();
      setLive(ev.name === 'write_scene' ? 'Kód írása' : 'Kód módosítása');
      break;
    case 'tool_progress': updateLive(fmtKb(ev.chars)); break;
    case 'render_start': {
      $('#renderLog').textContent = '';
      if (live && !live.thinking) clearLive(`${live.base}: kész${live.extra ? ' (' + live.extra + ')' : ''}.`);
      const label = ev.manual ? 'Kézi módosítás renderelése' : ev.quality === 'low_quality' ? 'Előnézet renderelése' : 'Végső videó renderelése';
      setLive(label); working(label);
      live.render = true; live.signal = Date.now();
      updateLive('indítás');
      break;
    }
    case 'render_progress': {
      if (live) { live.signal = Date.now(); const pc = renderPct(ev); if (pc != null || ev.phase === 'import') live.pct = pc ?? live.pct; }
      const t = progressText(ev);
      updateLive(t); working(live?.base, t);
      break;
    }
    case 'render_log': appendLog(ev.line); break;
    case 'render_failed':
      working(null); clearLive();
      activity('Hiba: ' + ev.error + ' – javítom.', 'warn');
      break;
    case 'render_done':
      working(null); clearLive();
      activity(`v${ev.version} kész – ${fmtSec(ev.duration)} videó, ${fmtDur(ev.seconds)} alatt renderelve${ev.manual ? ', API-költség nélkül' : ''}.`, 'ok');
      addVersion(ev.version, ev.video);
      if (state.busy && !ev.manual) setLive('Claude átnézi az előnézetet', { thinking: true });
      break;
    case 'export_done':
      working(null); clearLive();
      state.exportPath = ev.video;
      $('#exportName').textContent = 'Kész: ' + ev.video.split(/[\\/]/).pop();
      $('#exportResult').hidden = false;
      activity(ev.audio ? 'A végső videó elkészült, a hangsávval együtt.' : 'A végső videó elkészült.', 'ok');
      break;
    case 'audio_added': toast('Hang hozzáadva: ' + ev.clip.name); timeline.select({ type: 'clip', id: ev.clip.id }); break;
    case 'overlay_added':
      toast('Videó hozzáadva a fedősávra: ' + ev.overlay.name + (ev.overlay.link ? ' (a hangja a hangsávra került)' : ''));
      timeline.select({ type: 'overlay', id: ev.overlay.id });
      break;
    case 'audio_failed': toast('A hangfájlt nem tudtam betölteni: ' + ev.error, 7000); break;
    case 'reverted':
      activity(`Visszatértünk a v${ev.version} változathoz. A következő kérésed ebből indul.`, 'ok');
      showVersion(ev.version, ev.video);
      send({ cmd: 'tweaks' });
      break;
    case 'tweaks':
      if (state.ed.data?.hash !== ev.hash) edReset();
      state.ed.data = ev;
      renderEditor();
      break;
    case 'manual_done':
      if (ev.changed) { edReset(); send({ cmd: 'list' }); }   // refresh the version count in the sidebar
      else toast('Nincs mit módosítani: minden érték a régi.');
      renderEditor();
      break;
    case 'manual_failed':
      working(null); clearLive();
      activity('A kézi módosítás nem sikerült, a projekt változatlan maradt: ' + ev.error, 'err');
      break;
    case 'cancelled': working(null); clearLive(); endBubble(); activity('Leállítva.'); break;
    case 'code': $('#code').textContent = ev.code || '(még nincs kód)'; break;
    case 'usage': onUsage(ev); break;
    case 'style': state.style = ev.style; fillStyle(ev.style); if (!state.project) renderStarter(); break;
    case 'error': onError(ev.message); break;
    case 'turn_done':
      endBubble(); working(null); clearLive();
      if (ev.turn_cost) activity(`Ez a kérés: ${fmtUsd(ev.turn_cost)}, a projekt eddig összesen: ${fmtUsd(ev.project_cost)}.`, 'cost');
      if (state.project) { state.project.cost = ev.project_cost; showMeta(); }
      if (state.versions.length) send({ cmd: 'tweaks' });
      break;
    case 'stderr': appendLog(ev.line); break;
    case 'exited': if (ev.pid === state.pid) { state.pid = null; engineDown(); } break;
  }
}

function onError(message) {
  working(null); endBubble(); clearLive();
  const m = String(message);
  if (/authentication|401|invalid x-api-key/i.test(m)) activity('Az API-kulcs nem működik.', 'err', 'Beállítások', openSettings);
  else if (/credit balance|billing/i.test(m)) activity('Elfogyott az API-egyenleg. Tölts fel a console.anthropic.com oldalon.', 'err');
  else if (/overloaded|529|rate.?limit|429/i.test(m)) activity('Az API most túlterhelt. Próbáld újra egy perc múlva.', 'err');
  else activity(m.split('\n')[0], 'err');
  appendLog(m);
}

/* Live status line: one line at the bottom of the chat that follows the current phase,
   with a running timer, so a long render never looks like nothing is happening. */
let live = null;
function setLive(base, { thinking = false } = {}) {
  clearLive();
  const el = document.createElement('div');
  el.className = 'act live';
  el.innerHTML = '<span class="txt"></span><span class="pct" hidden></span><span class="clock"></span>' +
    '<div class="pbar indet" role="progressbar" aria-label="Renderelés" hidden><i></i></div>';
  $('#messages .chat-hint')?.remove();
  $('#messages').appendChild(el);
  live = { el, base, extra: '', start: Date.now(), thinking, pct: null };
  paintLive(); scrollChat();
}
function updateLive(extra) { if (live) { live.extra = extra; paintLive(); } }
function paintLive() {
  if (!live) return;
  const q = s => live.el.querySelector(s);
  let text = live.extra ? `${live.base}: ${live.extra}` : `${live.base}…`;
  const silent = live.render ? (Date.now() - live.signal) / 1000 : 0;
  if (silent > 15) text += ` (${fmtClock(silent)} óta nincs jel a renderelőtől – a Renderelési naplóban látszik, mi történt utoljára)`;
  q('.txt').textContent = text;
  q('.clock').textContent = fmtClock((Date.now() - live.start) / 1000);
  // progress bar while rendering: the share of animations done, or a moving stripe when unknown
  const bar = q('.pbar');
  bar.hidden = !live.render;
  const known = live.pct != null;
  bar.classList.toggle('indet', !known);
  q('.pbar i').style.width = known ? live.pct + '%' : '';
  if (known) bar.setAttribute('aria-valuenow', String(live.pct)); else bar.removeAttribute('aria-valuenow');
  q('.pct').hidden = !live.render || !known;
  q('.pct').textContent = known ? live.pct + '%' : '';
}
/** Overall render progress in percent, or null when the total number of animations is unknown. */
function renderPct(p) {
  if (p.phase === 'overlay' && p.pct != null) return Math.min(99, p.pct);
  if (p.phase === 'combine' || p.phase === 'audio' || p.phase === 'overlay') return 99;
  if (!p.anims) return null;
  const done = (p.phase === 'animate' || p.phase === 'wait') ? (p.anim - 1) + (p.pct ?? 0) / 100 : p.anim;
  return Math.max(0, Math.min(99, Math.floor(100 * done / p.anims)));
}
/** Removes the live line, or turns it into a normal finished line. */
function clearLive(finalText) {
  if (!live) return;
  if (finalText) { live.el.className = 'act'; live.el.textContent = finalText; } else live.el.remove();
  live = null;
}
setInterval(paintLive, 1000);

/** One line describing exactly what the renderer is doing (see engine/manim_agent/render_child.py). */
function progressText(p) {
  const n = p.anims ? `${p.anim}/${p.anims}.` : `${p.anim}.`;
  let t;
  switch (p.phase) {
    case 'import': t = 'Manim betöltése'; break;
    case 'build': t = 'objektumok előkészítése'; break;
    case 'tex': t = `${p.tex}. képlet fordítása: ${p.detail}`; break;
    case 'text': t = `szöveg előkészítése: „${p.detail}”`; break;
    case 'animate': t = `${n} animáció (${p.detail}), ${p.pct ?? 0}%`; break;
    case 'wait': t = `${n} animáció (várakozás, ${p.detail}), ${p.pct ?? 0}%`; break;
    case 'combine': t = 'videó összefűzése'; break;
    case 'audio': t = 'hangsáv keverése a videóhoz'; break;
    case 'overlay': t = `fedővideó és hang ráillesztése${p.pct != null ? ', ' + p.pct + '%' : ''}`; break;
    default: t = p.phase || 'renderelés';
  }
  if (p.anims && (p.phase === 'animate' || p.phase === 'wait')) {
    const all = Math.min(99, Math.round(100 * ((p.anim - 1) + (p.pct ?? 0) / 100) / p.anims));
    t += `, összesen kb. ${all}%`;
  }
  if (p.video_s && p.phase !== 'import') t += `, ${fmtSec(p.video_s)} videó kész`;
  if (p.phase_s >= 20) t += ` – ${fmtClock(p.phase_s)} óta ebben a lépésben`;
  return t;
}
function appendLog(line) {
  const log = $('#renderLog');
  log.textContent += line + '\n';
  if (log.textContent.length > 80000) log.textContent = log.textContent.slice(-50000);
}

/* ------------------------------------------------------------------ projects */
const ICON_PIN = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"><path d="M6 1.5h4l-.6 4.2 2.6 2.3v1H4v-1l2.6-2.3z"/><path d="M8 9v5.5"/></svg>';
const ICON_PIN_ON = ICON_PIN.replace('fill="none"', 'fill="currentColor"');
const ICON_TRASH = '<svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"><path d="M2.5 4h11M6 4V2.5h4V4M4 4l.7 9.5h6.6L12 4M6.8 6.5v4.5M9.2 6.5v4.5"/></svg>';

function renderProjects(items) {
  const ul = $('#projects');
  ul.innerHTML = '';
  items.forEach((p, i) => {
    if (i > 0 && items[i - 1].pinned && !p.pinned) ul.appendChild(Object.assign(document.createElement('li'), { className: 'sep', role: 'separator' }));
    const li = document.createElement('li');
    li.className = (p.pinned ? 'pinned' : '') + (state.project?.path === p.path ? ' active' : '');
    li.dataset.path = p.path;
    li.title = p.title;
    li.innerHTML = `<span class="p-name">${esc(p.title)}<small>${p.versions.length ? p.versions.length + ' változat' : 'még üres'}</small></span>` +
      `<span class="p-tools"><button type="button" class="pin" title="${p.pinned ? 'Kitűzés megszüntetése' : 'Kitűzés a lista tetejére'}" aria-label="${p.pinned ? 'Kitűzés megszüntetése' : 'Kitűzés'}">${p.pinned ? ICON_PIN_ON : ICON_PIN}</button>` +
      `<button type="button" class="del" title="Projekt törlése" aria-label="Projekt törlése">${ICON_TRASH}</button></span>`;
    li.onclick = () => { if (state.busy) return toast('Várd meg, amíg elkészül, vagy nyomd meg a Leállítás gombot.'); send({ cmd: 'open', project: p.path }); };
    li.querySelector('.pin').onclick = e => { e.stopPropagation(); send({ cmd: 'pin', project: p.path, pinned: !p.pinned }); };
    li.querySelector('.del').onclick = e => {
      e.stopPropagation();
      if (state.busy && state.project?.path === p.path) return toast('Ez a projekt most dolgozik. Állítsd le, aztán töröld.');
      if (!confirm(`Törlöd a(z) „${p.title}” projektet?\n\nEltűnik a listából; a mappája a Manim AI mappán belül a „Törölt projektek” mappába kerül, onnan kézzel még visszaállítható.`)) return;
      send({ cmd: 'delete_project', project: p.path });
    };
    ul.appendChild(li);
  });
}

function onOpened(p) {
  state.project = p;
  localStorage.setItem(LS_LAST, p.path);
  document.querySelectorAll('#projects li').forEach(li => li.classList.toggle('active', li.dataset.path === p.path));
  $('#title').value = p.title;
  showMeta();
  state.ed.data = null; edReset();
  if (p.versions.length) send({ cmd: 'tweaks' });
  $('#messages').innerHTML = '';
  $('#exportResult').hidden = true;
  $('#renderLog').textContent = '';
  state.versions = [...p.versions];
  renderHistory(p.history || []);
  renderChips();
  if (p.versions.length) showVersion(p.versions.at(-1), p.latest_video);
  else showEmpty();
  if (state.pendingFirst) { const t = state.pendingFirst; state.pendingFirst = null; submit(t); }
}

/** Rebuilds the chat from the saved conversation (text only; frames and code are not shown). */
function renderHistory(messages) {
  for (const m of messages) {
    const blocks = typeof m.content === 'string' ? [{ type: 'text', text: m.content }] : m.content;
    for (const b of blocks) {
      if (m.role === 'user' && b.type === 'text') {
        const text = b.text.replace(/^(\[App note:[\s\S]*?\]\s*)+/g, '').trim();
        if (text) userMsg(text);
      } else if (m.role === 'assistant' && b.type === 'text') {
        const el = document.createElement('div');
        el.className = 'msg assistant';
        el.innerHTML = marked.parse(b.text);
        $('#messages').appendChild(el);
      } else if (b.type === 'tool_result' && !b.is_error) {
        const first = Array.isArray(b.content) ? b.content[0]?.text : b.content;
        const v = /Render OK \(version (\d+)/.exec(first || '');
        if (v) activity(`v${v[1]} kész.`, 'ok');
      }
    }
  }
  scrollChat();
}

/* ------------------------------------------------------------------ chat */
function userMsg(text) {
  $('#messages .chat-hint')?.remove();
  const el = document.createElement('div');
  el.className = 'msg user';
  el.textContent = text;
  $('#messages').appendChild(el);
  scrollChat();
}

function streamText(text) {
  if (!state.bubble) {
    $('#messages .chat-hint')?.remove();
    const el = document.createElement('div');
    el.className = 'msg assistant';
    $('#messages').appendChild(el);
    state.bubble = { el, text: '' };
  }
  state.bubble.text += text;
  cancelAnimationFrame(streamText.raf);
  streamText.raf = requestAnimationFrame(() => {
    if (state.bubble) { state.bubble.el.innerHTML = marked.parse(state.bubble.text); scrollChat(); }
  });
}
function endBubble() {
  if (state.bubble) state.bubble.el.innerHTML = marked.parse(state.bubble.text);
  state.bubble = null;
}

function activity(text, kind = '', actionLabel, action) {
  $('#messages .chat-hint')?.remove();
  const el = document.createElement('div');
  el.className = 'act ' + kind;
  el.append(text);
  if (actionLabel) { const b = document.createElement('button'); b.className = 'ghost'; b.textContent = actionLabel; b.onclick = action; el.append(b); }
  $('#messages').appendChild(el);
  scrollChat();
}

function scrollChat() {
  const m = $('#messages');
  if (m.scrollHeight - m.scrollTop - m.clientHeight < 200) m.scrollTop = m.scrollHeight;
}

function setBusy(busy) {
  state.busy = busy;
  $('#btnStop').hidden = !busy;
  $('#btnSend').hidden = busy;
  $('#btnExport').disabled = busy;
  if (!busy) working(null);
  renderEditor();
}

function working(text, extra = '') {
  $('#working').hidden = !text;
  if (text) $('#workingText').textContent = extra ? `${text}: ${extra}` : `${text}…`;
}

function submit(text) {
  text = text.trim();
  if (!text || state.busy) return;
  if (!state.project) {                 // first message creates the project
    state.pendingFirst = text;
    send({ cmd: 'new', title: text.split('\n')[0].slice(0, 60), aspect: state.newAspect, mode: state.newMode,
           options: state.newOpts, colors: state.newColors || undefined });
    return;
  }
  userMsg(text);
  $('#messages').lastChild.scrollIntoView({ block: 'end' });
  setLive('Claude gondolkodik', { thinking: true });
  send({ cmd: 'send', text });
}

/* ------------------------------------------------------------------ stage */
function showEmpty() {
  const fresh = !state.project;   // no project yet: the start screen with all the video's settings
  $('#starter').hidden = !fresh;
  $('#screen').hidden = fresh;
  $('#video').hidden = true; $('#video').removeAttribute('src');
  $('#empty').hidden = false;
  $('#lanes').hidden = true; $('#laneToggle').hidden = true;
  setScreenAspect(state.project?.aspect || '16:9');
  if (fresh) { showMeta(); renderStarter(); }
  $('#versions').hidden = true; $('#exportBar').hidden = true; $('#editor').hidden = true;
  $('#timeline').hidden = true; $('#pending').hidden = true;
  timeline.stopAudio();
  $('#drawers').hidden = fresh;
  $('#code').textContent = '';
  if (!$('#messages').children.length) {
    $('#messages').innerHTML = fresh
      ? '<p class="chat-hint">Középen állítsd be a videót, aztán írd le itt, mit szeretnél látni. Minden kérés után elkészül egy gyors előnézet.</p>'
      : '<p class="chat-hint">Írd le lent, mit szeretnél látni. Minden kérés után elkészül egy gyors előnézet, amit aztán finomíthatunk.</p>';
  }
}

function addVersion(n, path) {
  if (!state.versions.includes(n)) state.versions.push(n);
  renderChips();
  showVersion(n, path);
}

function showVersion(n, path) {
  state.viewing = n;
  const v = $('#video');
  v.src = videoUrl(path || `${state.project.path}/renders/v${String(n).padStart(3, '0')}.mp4`);
  v.hidden = false; $('#empty').hidden = true;
  $('#starter').hidden = true; $('#screen').hidden = false;
  setScreenAspect(state.project?.aspect);
  const lanes = state.project?.aspect === '9:16';
  $('#laneToggle').hidden = !lanes;
  $('#lanes').hidden = !lanes || !$('#showLanes').checked;
  v.play().catch(() => {});
  $('#versions').hidden = false; $('#exportBar').hidden = false; $('#drawers').hidden = false;
  renderChips();
  if ($('#codeDrawer').open) send({ cmd: 'code', version: n });
  renderEditor();
}

function renderChips() {
  const box = $('#chips');
  box.innerHTML = '';
  for (const n of state.versions) {
    const b = document.createElement('button');
    b.textContent = 'v' + n;
    b.classList.toggle('current', n === state.viewing);
    b.onclick = () => showVersion(n);
    box.appendChild(b);
  }
  box.lastChild?.scrollIntoView({ inline: 'end', block: 'nearest' });
  $('#btnRevert').hidden = !state.versions.length || state.viewing === state.versions.at(-1);
}

/* ------------------------------------------------------------------ settings */
async function openSettings() {
  $('#modelSelect').value = state.model;
  $('#settingsStatus').textContent = '';
  send({ cmd: 'get_style' });
  state.env = await invoke('env_status');
  $('#projectsDir').textContent = state.env.projects_dir;
  $('#envDir').textContent = state.env.env_dir;
  $('#settings').showModal();
}

/* ------------------------------------------------------------------ wiring */
$('#btnInstall').onclick = () => runInstall(false);   // retry redoes only what is missing; full reinstall is in Settings
$('#btnSaveKey').onclick = async () => { if (await saveKey($('#keyInput'), $('#keyStatus'))) afterEnv(); };
$('#keyInput').onkeydown = e => { if (e.key === 'Enter') $('#btnSaveKey').click(); };
document.addEventListener('click', e => { const a = e.target.closest('[data-link]'); if (a) { e.preventDefault(); openLink(a.dataset.link); } });

$('#btnNew').onclick = () => {
  if (state.busy) return toast('Várd meg, amíg elkészül, vagy nyomd meg a Leállítás gombot.');
  startNewProject();
};
function startNewProject() {
  state.project = null;
  localStorage.removeItem(LS_LAST);
  $('#title').value = ''; $('#messages').innerHTML = ''; state.versions = [];
  state.ed.data = null; edReset();
  document.querySelectorAll('#projects li').forEach(li => li.classList.remove('active'));
  showEmpty();
  $('#input').focus();
}
$('#examples').append(...EXAMPLES.map(t => { const b = document.createElement('button'); b.textContent = t; b.onclick = () => { $('#input').value = t; $('#input').focus(); }; return b; }));

$('#composer').onsubmit = e => { e.preventDefault(); const t = $('#input').value; if (t.trim() && !state.busy) { $('#input').value = ''; submit(t); } };
$('#input').onkeydown = e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('#composer').requestSubmit(); } };
$('#btnStop').onclick = () => send({ cmd: 'cancel' });

$('#title').onchange = () => { if (state.project && $('#title').value.trim()) send({ cmd: 'rename', title: $('#title').value.trim() }); };
$('#btnRevert').onclick = () => { if (!state.busy && state.viewing) send({ cmd: 'revert', version: state.viewing }); };
$('#codeDrawer').ontoggle = () => { if ($('#codeDrawer').open && state.project) send({ cmd: 'code', version: state.viewing }); };

$('#btnExport').onclick = () => { $('#exportResult').hidden = true; send({ cmd: 'export', quality: $('#quality').value }); };
$('#btnSaveAs').onclick = async () => {
  const { save } = await import('@tauri-apps/plugin-dialog');
  const name = (state.project?.title || 'animacio').replace(/[\\/:*?"<>|]+/g, '').slice(0, 60) + '.mp4';
  const dst = await save({ defaultPath: name, filters: [{ name: 'MP4 videó', extensions: ['mp4'] }] });
  if (dst) { await invoke('copy_file', { src: state.exportPath, dst }); toast('Elmentve: ' + dst); }
};
$('#btnReveal').onclick = async () => { const { revealItemInDir } = await import('@tauri-apps/plugin-opener'); revealItemInDir(state.exportPath); };

$('#btnSettings').onclick = openSettings;
$('#btnOpenProjects').onclick = async () => { const { revealItemInDir } = await import('@tauri-apps/plugin-opener'); revealItemInDir(state.env.projects_dir).catch(() => toast('A mappa még nem létezik – az első animációval jön létre.')); };
$('#btnSettingsSave').onclick = async e => {
  e.preventDefault();
  if ($('#keyInput2').value.trim()) {
    if (!(await saveKey($('#keyInput2'), $('#settingsStatus')))) return;
    await startEngine();          // restart with the new key
  }
  send({ cmd: 'set_style', style: readStyle() });
  const model = $('#modelSelect').value;
  if (model !== state.model) {
    state.model = model; localStorage.setItem(LS_MODEL, model);
    $('#modelLabel').textContent = MODELS[model] || model;
    send({ cmd: 'set_model', model });
  }
  $('#settings').close();
};
$('#btnRepair').onclick = async () => {
  if (!confirm('Újratelepíted a Python- és LaTeX-környezetet? Ez néhány percig tart. A projektjeid megmaradnak.')) return;
  $('#settings').close();
  state.pid = null; await invoke('agent_stop');
  showSetup(); document.querySelectorAll('.steps li').forEach(li => (li.className = ''));
  runInstall(true);
};
$('#btnRemoveEnv').onclick = async () => {
  if (!confirm('Törlöd a Python- és LaTeX-környezetet (kb. 600 MB)? A projektjeid megmaradnak; a következő indításkor újra le kell tölteni.')) return;
  state.pid = null;
  try { await invoke('env_remove'); toast('A környezet törölve.'); $('#settings').close(); showSetup(); document.querySelectorAll('.steps li').forEach(li => (li.className = '')); $('#btnInstall').disabled = false; }
  catch (err) { $('#settingsStatus').textContent = String(err); }
};

const fmtSec = s => (s == null ? '?' : (Math.round(s * 10) / 10).toString().replace('.', ',') + ' mp');
const fmtClock = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const fmtDur = s => (s == null ? '?' : s < 60 ? fmtSec(s) : `${Math.floor(s / 60)} perc ${Math.round(s % 60)} mp`);
const fmtKb = n => `${(n / 1024).toFixed(1).replace('.', ',')} kB`;

/* ------------------------------------------------------------------ cost, aspect, style */
const ASPECT_CSS = { '16:9': '16 / 9', '9:16': '9 / 16', '1:1': '1 / 1', '4:3': '4 / 3' };
function setScreenAspect(aspect) { $('#screen').style.setProperty('--ar', ASPECT_CSS[aspect] || '16 / 9'); }

function showMeta() {
  const el = $('#projMeta');
  if (!state.project) {
    el.hidden = false;
    el.textContent = `Új animáció, ${state.newAspect}`;
    return;
  }
  el.hidden = false;
  el.textContent = `${state.project.aspect || '16:9'}, eddig ${fmtUsd(state.project.cost || 0)}`;
  el.title = 'Képarány és az eddigi API-költség';
}

/** One muted line per API call: what it cost and how many tokens went in and out. */
function onUsage(u) {
  if (u.cost == null) return activity(`API-hívás (${u.model}): ${fmtTok(u.input + u.cache_read + u.cache_write)} be, ${fmtTok(u.output)} ki – ennek a modellnek nem ismerem az árát.`, 'cost');
  const inTok = u.input + u.cache_read + u.cache_write;
  const el = document.createElement('div');
  el.className = 'act cost';
  el.textContent = `API-hívás: ${fmtUsd(u.cost)} (${fmtTok(inTok)} be, ebből ${fmtTok(u.cache_read)} gyorsítótárból; ${fmtTok(u.output)} ki)`;
  // keep the live status line at the bottom
  if (live) $('#messages').insertBefore(el, live.el); else $('#messages').appendChild(el);
  if (state.project) { state.project.cost = u.project_cost; showMeta(); }
  scrollChat();
}

function fillStyle(st) {
  $('#styleFont').value = st.text_font || '';
  $('#styleMath').value = st.math_font || 'bonum';
  $('#styleBg').value = st.background || '#000000';
  $('#styleText').value = st.text_color || '#ffffff';
  [0, 1, 2].forEach(i => ($(`#stylePal${i}`).value = (st.palette || [])[i] || '#58c4dd'));
  $('#styleNotation').value = st.notation || '';
}
function readStyle() {
  return {
    text_font: $('#styleFont').value.trim(),
    math_font: $('#styleMath').value,
    background: $('#styleBg').value, text_color: $('#styleText').value,
    palette: [0, 1, 2].map(i => $(`#stylePal${i}`).value),
    notation: $('#styleNotation').value.trim(),
  };
}
$('#btnStyleReset').onclick = () => fillStyle({ text_font: 'TeX Gyre Bonum', math_font: 'bonum', background: '#000000', text_color: '#ffffff', palette: ['#58c4dd', '#f7d96f', '#fc6255'], notation: '' });

$('#aspects').onclick = e => {
  const b = e.target.closest('[data-aspect]');
  if (!b) return;
  state.newAspect = b.dataset.aspect;
  localStorage.setItem(LS_ASPECT, state.newAspect);
  showMeta(); renderStarter();
};

const fmtUsd = n => {
  const v = Number(n || 0);
  return (v < 0.01 ? v.toFixed(4) : v < 1 ? v.toFixed(3) : v.toFixed(2)).replace('.', ',') + ' $';
};
const fmtTok = n => (n >= 1000 ? (n / 1000).toFixed(1).replace('.', ',') + 'k' : String(n || 0));

$('#showLanes').onchange = () => { $('#lanes').hidden = !$('#showLanes').checked; };
$('#modeExplain').onchange = () => {
  state.newMode = $('#modeExplain').checked ? 'explain' : 'clean';
  localStorage.setItem(LS_MODE, state.newMode);
  renderStarter();
};
/** Explanation mode of an open project (switch in the editor's Projekt tab); Claude applies it next time. */
function setProjectMode(mode) {
  if (!state.project || mode === state.project.mode) return;
  state.project.mode = mode;
  send({ cmd: 'set_mode', mode });
  activity(mode === 'explain'
    ? 'Magyarázó mód: a következő chat-kéréstől cím, lépésenkénti feliratok és összegzés is lesz.'
    : 'Csak animáció mód: a következő chat-kéréstől nem lesz magyarázó szöveg, csak a matematikai jelölések.');
}

/* ------------------------------------------------------------------ start screen */
function themeColors(key) {
  const t = THEMES[key];
  if (t?.background) return t;
  const st = state.style || {};
  return { background: st.background || '#000000', text_color: st.text_color || '#FFFFFF',
           palette: (st.palette && st.palette.length >= 3) ? st.palette : THEMES.dark.palette };
}

function paintMock(c) {
  const m = $('#mock');
  m.style.setProperty('--bg', c.background); m.style.setProperty('--fg', c.text_color);
  c.palette.slice(0, 3).forEach((p, i) => m.style.setProperty('--p' + i, p));
}

/** Five colour pickers (background, text, three palette roles). onChange gets a full colour set
    when a picker is closed; onLive (optional) follows the picker while it is open. */
function buildPalette(box, colors, onChange, onLive) {
  box.innerHTML = '';
  const read = () => {
    const next = { background: colors.background, text_color: colors.text_color, palette: [...(colors.palette || [])].slice(0, 3) };
    box.querySelectorAll('input').forEach(inp => {
      const k = inp.dataset.k, v = inp.value.toUpperCase();
      if (/^\d$/.test(k)) next.palette[Number(k)] = v; else next[k] = v;
    });
    return next;
  };
  for (const [k, label] of PAL_FIELDS) {
    const lab = document.createElement('label');
    lab.className = 'pal-sw';
    const inp = document.createElement('input');
    inp.type = 'color'; inp.dataset.k = String(k);
    inp.value = String((typeof k === 'number' ? colors.palette?.[k] : colors[k]) || '#000000').toLowerCase();
    inp.oninput = () => onLive?.(read());
    inp.onchange = () => onChange(read());
    lab.append(inp, Object.assign(document.createElement('span'), { textContent: label }));
    box.append(lab);
  }
}

function buildThemes(box, current, onPick, custom = false) {
  box.innerHTML = '';
  for (const [key, t] of Object.entries(THEMES)) {
    const c = themeColors(key);
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'theme' + (key === current ? ' on' : '');
    b.setAttribute('role', 'radio'); b.setAttribute('aria-checked', String(key === current));
    b.innerHTML = `<span class="sw" style="background:${esc(c.background)}">` +
      c.palette.slice(0, 3).map(p => `<i style="background:${esc(p)}"></i>`).join('') +
      `<b style="color:${esc(c.text_color)}">Aa</b></span>${esc(t.name)}`;
    b.onclick = () => onPick(key);
    box.appendChild(b);
  }
  if (custom) {
    const tag = document.createElement('span');
    tag.className = 'theme-own'; tag.textContent = 'Saját színek';
    tag.title = 'A színeket egyenként állítottad be. Egy séma kiválasztása visszaállítja azokat.';
    box.appendChild(tag);
  }
}

function setOpt(key, value) {
  if (value) state.newOpts[key] = value; else delete state.newOpts[key];
  localStorage.setItem(LS_OPTS, JSON.stringify(state.newOpts));
  renderStarter();
}

function renderStarter() {
  document.querySelectorAll('#aspects button').forEach(b => b.classList.toggle('on', b.dataset.aspect === state.newAspect));
  const explain = state.newMode === 'explain';
  $('#modeExplain').checked = explain;
  $('#modeHint').textContent = explain
    ? 'Cím, lépésenkénti feliratok és összegzés a videóban.'
    : 'Csak az animáció és a matematikai jelölések – ha külön narrálod.';
  document.querySelectorAll('.starter .seg').forEach(seg => seg.querySelectorAll('button').forEach(b => {
    const on = (state.newOpts[seg.dataset.opt] || '') === b.dataset.value;
    b.classList.toggle('on', on); b.setAttribute('aria-checked', String(on));
  }));
  const theme = THEMES[state.newOpts.theme] ? state.newOpts.theme : 'settings';
  const own = state.newColors;
  buildThemes($('#themes'), own ? null : theme, key => {
    state.newColors = null; localStorage.removeItem(LS_COLORS);
    setOpt('theme', key === 'settings' ? '' : key);
  }, !!own);
  const c = own || themeColors(theme);
  buildPalette($('#newPalette'), c, next => {
    state.newColors = next; localStorage.setItem(LS_COLORS, JSON.stringify(next));
    renderStarter();
  }, live => paintMock(live));

  // live sample of the choices: shape, colours, explanatory text, safe lanes
  const m = $('#mock');
  m.style.setProperty('--ar', ASPECT_CSS[state.newAspect] || '16 / 9');
  paintMock(c);
  const tall = state.newAspect === '9:16';
  m.classList.toggle('tall', tall);
  $('#mockTitle').hidden = !explain; $('#mockCaption').hidden = !explain;
  $('#mockLanes').hidden = !tall;
  $('#mockCap').textContent = `Minta: ${state.newAspect}, ${own ? 'saját' : THEMES[theme].name.toLowerCase()} színek` +
    (tall ? '. A csíkozott sávokat a TikTok/Reels felülete takarja, oda nem kerül tartalom.' : '.');
}

document.querySelectorAll('.starter .seg').forEach(seg => {
  seg.onclick = e => { const b = e.target.closest('button'); if (b) setOpt(seg.dataset.opt, b.dataset.value); };
});

/* ------------------------------------------------------------------ manual editor
   Edits the literal values of the current scene (texts, formulas, colours, sizes, timings) and
   re-renders locally. The engine patches only those characters of the code (tweaks.py), so this
   costs no API tokens; Claude just gets a one-line note per change with the next chat message. */
const ED_TABS = [
  ['text', 'Szövegek', it => it.kind === 'text' || it.kind === 'formula'],
  ['color', 'Színek', it => it.kind === 'color'],
  ['number', 'Méretek', it => it.kind === 'number'],
  ['duration', 'Időzítés', it => it.kind === 'duration'],
  ['project', 'Projekt', null],
];
const ED_EMPTY = {
  text: 'Ebben a jelenetben nincs közvetlenül szerkeszthető szöveg vagy képlet (pl. mert a kód számolja ki őket). Ilyenkor kérd a chatben.',
  color: 'A kódban nincs külön megadott szín: minden a fenti színpalettát használja.',
  number: 'Nincs közvetlenül állítható méret ebben a jelenetben.',
  duration: 'Nincs külön állítható időzítés. Az egész videó tempója a Projekt fülön állítható.',
};

function edReset(keepHistory = false) {
  state.ed.changes.clear(); state.ed.theme = null; state.ed.speed = null; state.ed.colors = null; state.ed.plan = null;
  if (!keepHistory) edHistClear();
}
function edPending() {
  return state.ed.changes.size + (state.ed.theme != null || state.ed.colors != null) + (state.ed.speed != null) + (state.ed.plan != null);
}
function edEditable() {
  const d = state.ed.data;
  return !!d && !d.error && !state.busy && d.version != null && d.version === state.viewing;
}

function renderEditor() {
  const box = $('#editor');
  box.hidden = !state.project || !state.versions.length || $('#video').hidden;
  timeline.render();
  if (box.hidden) { $('#pending').hidden = true; return; }
  edTouched.inRender = true;
  const d = state.ed.data;
  let note = '';
  if (!d) note = 'Betöltés…';
  else if (d.error) note = d.error;
  else if (d.version == null) note = 'A jelenlegi kódhoz nincs kész előnézet (pl. félbemaradt javítás). Kérj javítást a chatben, vagy térj vissza egy változathoz.';
  else if (state.viewing !== d.version) note = `Most a v${state.viewing} változatot nézed, a szerkesztő a v${d.version} változatot módosítja. Válts a v${d.version} változatra, vagy a „Visszatérés ehhez” gombbal folytasd ebből.`;
  else if (state.busy) note = 'Amíg Claude vagy a renderelő dolgozik, a szerkesztés szünetel.';
  $('#edNote').hidden = !note; $('#edNote').textContent = note;

  const body = $('#edBody');
  body.innerHTML = '';
  body.classList.toggle('locked', !edEditable());
  if (state.ed.tab === 'project') renderProjectTab(body);
  else {
    const list = (d?.items || []).filter(ED_TABS.find(t => t[0] === state.ed.tab)[2]);
    if (state.ed.tab === 'color' && d && !d.error) body.appendChild(paletteBlock());
    if (d && !list.length) body.insertAdjacentHTML('beforeend', `<p class="hint">${esc(ED_EMPTY[state.ed.tab])}</p>`);
    if (state.ed.tab === 'color' && list.length) body.appendChild(usedColors(list));
    for (let i = 0; i < list.length;) {      // the parts of one split formula share a row
      let j = i + 1;
      if (list[i].group) while (j < list.length && list[j].group === list[i].group) j++;
      body.appendChild(edRow(list.slice(i, j)));
      i = j;
    }
  }
  edTouched();
  edTouched.inRender = false;
}

/** Tabs (with counts and a dot for pending changes) and the apply bar; cheap, keeps input focus. */
function edTouched() {
  const items = state.ed.data?.items || [];
  const tabs = $('#edTabs');
  tabs.innerHTML = '';
  for (const [key, label, f] of ED_TABS) {
    const mine = f ? items.filter(f) : [];
    const changed = f ? mine.some(it => state.ed.changes.has(it.id)) || (key === 'color' && (state.ed.theme != null || state.ed.colors != null))
      : state.ed.speed != null;
    const b = document.createElement('button');
    b.type = 'button'; b.setAttribute('role', 'tab'); b.setAttribute('aria-selected', String(state.ed.tab === key));
    b.className = 'tab' + (state.ed.tab === key ? ' on' : '');
    const rows = new Set(mine.map(it => it.group || it.id)).size;   // a split formula is one row
    b.innerHTML = esc(label) + (f ? ` <small>${rows}</small>` : '') + (changed ? ' <i class="dot"></i>' : '');
    b.onclick = () => { state.ed.tab = key; renderEditor(); };
    tabs.appendChild(b);
  }
  if (!edTouched.inRender) timeline.render();
  const n = edPending();
  $('#pending').hidden = !n;
  $('#edCount').textContent = `${n} módosítás vár`;
  $('#edApply').disabled = !edEditable();
}

function edRow(group) {
  const it = group[0];
  const row = document.createElement('div');
  row.className = 'ed-row' + (group.some(g => state.ed.changes.has(g.id)) ? ' changed' : '');
  const lab = document.createElement('div');
  lab.className = 'ed-label';
  // plain names: which object (engine tweaks.describe), what is set on it, and in which scene
  const obj = it.object || '';
  let title, sub;
  if (it.kind === 'duration') { title = it.action === 'wait' ? 'Szünet' : (obj || 'Animáció'); sub = it.action === 'wait' ? 'kivárás' : 'animáció hossza'; }
  else if (it.kind === 'text' || it.kind === 'formula') { title = obj || it.label.replace(/ \(.*\)$/, ''); sub = it.kind === 'formula' ? 'képlet' : 'szöveg'; }
  else { title = obj || it.context || it.label; sub = it.label; }
  const scene = sceneOf(it.t);
  if (scene) sub = `${sub} · ${scene}`;
  lab.innerHTML = `<b>${esc(title)}</b><small>${esc(sub)}</small>`;
  lab.title = `${title}\n${it.line}. sor a kódban${it.context ? ': ' + it.context : ''}`;
  const inputs = document.createElement('div');
  inputs.className = 'ed-input' + (group.length > 1 ? ' parts' : '');
  for (const g of group) inputs.appendChild(edInput(g, row, group));
  row.append(lab, inputs);
  if (it.t != null) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'ghost small seek';
    b.textContent = '▶ ' + fmtSec(it.t);
    b.title = 'Ugrás ehhez a ponthoz a videóban';
    b.onclick = () => seek(it.t);
    row.append(b);
  } else row.append(document.createElement('span'));
  return row;
}

function edInput(it, row, group) {
  const cur = state.ed.changes.has(it.id) ? state.ed.changes.get(it.id) : it.value;
  let el, focusEl;
  if (it.kind === 'text' || it.kind === 'formula') {
    const long = String(it.value).length > 48 || String(it.value).includes('\n');
    el = focusEl = document.createElement(long ? 'textarea' : 'input');
    if (long) el.rows = Math.min(4, String(it.value).split('\n').length + 1);
    el.value = cur;
    el.spellcheck = it.kind === 'text';
    if (it.kind === 'formula') { el.classList.add('tex'); el.title = 'LaTeX-képlet, pl. \\frac{a}{b}, x^2, \\sqrt{x}'; }
    el.oninput = () => edSet(it, el.value, row, group);
  } else if (it.kind === 'color') {
    el = document.createElement('span'); el.className = 'color';
    const c = focusEl = document.createElement('input');
    c.type = 'color'; c.value = String(cur).toLowerCase();
    const hex = document.createElement('code'); hex.textContent = String(cur).toUpperCase();
    c.oninput = () => { hex.textContent = c.value.toUpperCase(); edSet(it, c.value.toUpperCase(), row, group); };
    el.append(c, hex);
  } else {
    el = document.createElement('span'); el.className = 'num';
    const n = focusEl = document.createElement('input');
    n.type = 'number'; n.step = it.step; n.min = it.min; n.max = it.max;
    n.value = cur ?? '';
    if (it.kind === 'duration') {
      n.placeholder = it.actual != null ? String(it.actual) : (it.action === 'wait' ? '1' : 'alap');
      n.title = 'Másodperc. Üresen hagyva marad az eredeti hossz.';
    }
    n.oninput = () => edSet(it, n.value === '' ? null : Number(n.value), row, group);
    el.append(n);
    if (it.kind === 'duration') el.append(Object.assign(document.createElement('small'), { textContent: 'mp' }));
  }
  focusEl.addEventListener('focus', () => { if (it.t != null) seek(it.t); });   // show the moment being edited
  return el;
}

/** "„Bevezetés” jelenet" for a moment of the video, from the render's scenes. */
function sceneOf(t) {
  const secs = state.ed.data?.sections || [];
  if (t == null || secs.length < 2) return '';
  const s = secs.find(x => t >= x.start - 1e-6 && t <= x.start + x.duration + (x.pause || 0) + 1e-6);
  return s ? `„${s.name}”` : '';
}

/** Colours tab, top: every distinct colour once, with how many objects use it, to swap all at once. */
function usedColors(list) {
  const groups = new Map();
  for (const it of list) {
    const k = String(it.value).toUpperCase();
    if (!groups.has(k)) groups.set(k, []);
    groups.get(k).push(it);
  }
  const box = document.createElement('div');
  box.className = 'ed-used';
  box.innerHTML = '<div class="ed-label"><b>Használt színek</b><small>Egy színt itt az összes helyén egyszerre cserélhetsz; lent objektumonként.</small></div>';
  const chips = document.createElement('div');
  chips.className = 'used-chips';
  for (const [hex, items] of groups) {
    const cur = state.ed.changes.has(items[0].id) ? state.ed.changes.get(items[0].id) : hex;
    const lab = document.createElement('label');
    lab.className = 'used' + (items.some(i => state.ed.changes.has(i.id)) ? ' changed' : '');
    lab.title = items.map(i => '• ' + (i.object || i.context || i.label)).join('\n');
    const c = document.createElement('input');
    c.type = 'color'; c.value = String(cur).toLowerCase();
    c.onchange = () => {
      edRecord();
      for (const i of items) {
        if (c.value.toUpperCase() === String(i.value).toUpperCase()) state.ed.changes.delete(i.id);
        else state.ed.changes.set(i.id, c.value.toUpperCase());
      }
      renderEditor();
    };
    lab.append(c, Object.assign(document.createElement('span'), { textContent: `${items.length}×` }));
    chips.append(lab);
  }
  box.append(chips);
  return box;
}

/** Colours tab, first row: the project's palette (presets plus the five main colours). Pending until applied. */
function paletteBlock() {
  const box = document.createElement('div');
  box.className = 'ed-palette' + (state.ed.theme != null || state.ed.colors != null ? ' changed' : '');
  box.innerHTML = '<div class="ed-label"><b>Színpaletta</b><small>Háttér, szöveg és a fő színek. A kódban szereplő régi palettaszínek is követik.</small></div>';
  const right = document.createElement('div');
  right.className = 'ed-pal-body';
  const themesBox = document.createElement('div'); themesBox.className = 'themes compact';
  const colorsBox = document.createElement('div'); colorsBox.className = 'palette';
  right.append(themesBox, colorsBox);
  box.append(right);
  const d = { ...state.ed.data };
  if (!d.style_colors?.palette) d.style_colors = themeColors(d.theme || 'settings');   // older engine
  const resetToTheme = state.ed.colors && !state.ed.colors.palette;
  const own = state.ed.colors?.palette ? state.ed.colors : (!resetToTheme && state.ed.theme == null && d.colors ? d.style_colors : null);
  const theme = state.ed.theme ?? d.theme ?? 'settings';
  const shown = own || (state.ed.theme != null || resetToTheme ? themeColors(theme) : d.style_colors);
  buildThemes(themesBox, own ? null : theme, key => {
    edRecord();
    state.ed.theme = key === d.theme ? null : key;
    state.ed.colors = d.colors ? {} : null;          // a preset replaces the project's own colours
    if (state.ed.theme == null && !d.colors) state.ed.colors = null;
    renderEditor();
  }, !!own);
  buildPalette(colorsBox, shown, next => {
    edRecord();
    const base = d.style_colors;
    const same = !state.ed.theme && JSON.stringify(next) === JSON.stringify({ background: base.background, text_color: base.text_color, palette: base.palette.slice(0, 3) });
    state.ed.colors = same ? null : next;
    renderEditor();
  });
  return box;
}

function edSet(it, value, row, group) {
  edRecord('item-' + it.id);
  let same;
  if (it.kind === 'color') same = String(value).toUpperCase() === String(it.value).toUpperCase();
  else if (it.kind === 'number' || it.kind === 'duration') same = value == null || Number.isNaN(value) || Number(value) === Number(it.value);
  else same = value === it.value;
  if (same) state.ed.changes.delete(it.id); else state.ed.changes.set(it.id, value);
  row.classList.toggle('changed', group.some(g => state.ed.changes.has(g.id)));
  edTouched();
}

function renderProjectTab(body) {
  const d = state.ed.data || {};
  const row = (title, sub, control, free = false) => {
    const r = document.createElement('div');
    r.className = 'ed-row wrap' + (free ? ' free-row' : '');
    r.innerHTML = `<div class="ed-label"><b>${esc(title)}</b><small>${esc(sub)}</small></div>`;
    const c = document.createElement('div'); c.className = 'ed-input'; c.append(control);
    r.append(c, document.createElement('span'));
    body.appendChild(r);
    return r;
  };
  // explanation mode needs Claude, so it applies with the next chat message
  const mode = document.createElement('label');
  mode.className = 'mode';
  mode.innerHTML = '<input type="checkbox" /><span class="switch"></span><span>Cím, feliratok, összegzés</span>';
  const cb = mode.querySelector('input');
  cb.checked = (state.project?.mode || 'explain') === 'explain';
  cb.disabled = state.busy;
  cb.onchange = () => setProjectMode(cb.checked ? 'explain' : 'clean');
  row('Magyarázó szöveg', 'Claude a következő chat-kérésnél alakítja át (ez már API-hívás).', mode, true);

  const speed = state.ed.speed ?? d.speed ?? 1;
  const seg = document.createElement('div'); seg.className = 'seg';
  for (const v of SPEEDS) {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = String(v).replace('.', ',') + '×';
    b.className = Math.abs(v - speed) < 1e-6 ? 'on' : '';
    b.onclick = () => { edRecord(); state.ed.speed = Math.abs(v - (d.speed ?? 1)) < 1e-6 ? null : v; renderEditor(); };
    seg.append(b);
  }
  row('Lejátszási sebesség', 'Az egész videóra. Jelenetenként a fenti idővonalon állíthatod.', seg).classList.toggle('changed', state.ed.speed != null);
  const hint = document.createElement('p');
  hint.className = 'hint';
  hint.textContent = 'A színpaletta a Színek fülön, a jelenetek sebessége és a szünetek az idővonalon állíthatók.';
  body.appendChild(hint);
}

function seek(t) {
  const v = $('#video');
  if (v.hidden || !Number.isFinite(t)) return;
  v.pause();
  v.currentTime = Math.max(0, t - 0.04);
}

$('#edDiscard').onclick = () => { edRecord(); edReset(true); renderEditor(); };

/* ------------------------------------------------------------------ undo / redo
   Snapshots of everything the manual editor, palette and timeline hold before it is applied, plus
   the timeline's audio clips and overlay videos (which are saved right away). Ctrl+Z / Ctrl+Y /
   Ctrl+Shift+Z and the ↶ ↷ buttons (editor and timeline). Typing in one field counts as one step.
   Cleared when the changes are rendered. */
const hist = { past: [], future: [], key: null, t: 0 };
const edMedia = () => ({ clips: state.ed.data?.plan?.clips || [], overlays: state.ed.data?.plan?.overlays || [] });
function edSnap() {
  const ed = state.ed;
  return JSON.stringify({ changes: [...ed.changes], theme: ed.theme, speed: ed.speed, colors: ed.colors, plan: ed.plan, ...edMedia() });
}
function edRecord(key) {
  const now = Date.now();
  if (key && key === hist.key && now - hist.t < 1500) { hist.t = now; return; }   // keep typing as one step
  const s = edSnap();
  if (hist.past.at(-1) !== s) hist.past.push(s);
  if (hist.past.length > 200) hist.past.shift();
  hist.future = [];
  hist.key = key; hist.t = now;
  edHistButtons();
}
function edHistClear() { hist.past = []; hist.future = []; hist.key = null; edHistButtons(); }
/** Saves the timeline's clips and overlays. Shown at once (the engine confirms with a tweaks event),
    so quick edits and undo steps in a row always start from what is on screen. */
function sendMedia(clips, overlays) {
  const d = state.ed.data;
  if (d?.plan) d.plan = { ...d.plan, clips, overlays };
  send({ cmd: 'set_clips', clips, overlays });
  timeline.render();
}
function edRestore(snap) {
  const s = JSON.parse(snap);
  state.ed.changes = new Map(s.changes);
  state.ed.theme = s.theme; state.ed.speed = s.speed; state.ed.colors = s.colors; state.ed.plan = s.plan;
  const media = { clips: s.clips || [], overlays: s.overlays || [] };
  if (JSON.stringify(media) !== JSON.stringify(edMedia())) sendMedia(media.clips, media.overlays);
  hist.key = null;
  edHistButtons();
  renderEditor();
}
/** Steps through the history, skipping entries that look like the current state (a click that
    recorded but changed nothing), so every press visibly undoes something. */
function edStep(from, to) {
  if (!edEditable()) return;
  const now = edSnap();
  while (from.length && from.at(-1) === now) from.pop();
  if (!from.length) { edHistButtons(); return; }
  to.push(now);
  edRestore(from.pop());
}
function edUndo() { edStep(hist.past, hist.future); }
function edRedo() { edStep(hist.future, hist.past); }
function edHistButtons() {
  $('#edUndo').disabled = !hist.past.length;
  $('#edRedo').disabled = !hist.future.length;
  timeline.setHistory(hist.past.length > 0, hist.future.length > 0);
}
$('#edUndo').onclick = edUndo;
$('#edRedo').onclick = edRedo;

/* ------------------------------------------------------------------ keyboard
   Space: play / pause the preview (except while typing). Ctrl+Z / Ctrl+Y: editor undo / redo,
   except in text fields outside the editor (chat, title, settings), which keep their own undo. */
const typing = el => !!el && (el.isContentEditable || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' ||
  (el.tagName === 'INPUT' && !['checkbox', 'radio', 'range', 'color', 'button'].includes(el.type)));
document.addEventListener('keydown', e => {
  if (document.querySelector('dialog[open]')) return;
  const t = e.target;
  if ((e.key === ' ' || e.code === 'Space') && !e.ctrlKey && !e.metaKey && !e.altKey && !typing(t)) {
    if ($('#video').hidden) return;
    e.preventDefault();   // no page scroll, no click on a focused button, no double toggle on the video
    timeline.togglePlay();
    return;
  }
  const mod = e.ctrlKey || e.metaKey;
  // timeline tools: S cut at the playhead, C blade, V/Esc select, Delete removes the selected clips
  if (!mod && !e.altKey && !typing(t) && !t.closest('.chat, dialog') && timeline.handleKey(e)) { e.preventDefault(); return; }
  if (!mod || $('#editor').hidden) return;
  const k = e.key.toLowerCase();
  if (k !== 'z' && k !== 'y') return;
  if (typing(t) && !t.closest('#editor, #timeline')) return;
  e.preventDefault();
  if (k === 'y' || e.shiftKey) edRedo(); else edUndo();
});
document.addEventListener('keyup', e => { if ((e.key === ' ' || e.code === 'Space') && !typing(e.target)) e.preventDefault(); });
$('#edApply').onclick = () => {
  const d = state.ed.data;
  if (!edEditable() || !edPending()) return;
  send({
    cmd: 'apply_tweaks', hash: d.hash,
    changes: [...state.ed.changes].map(([id, value]) => ({ id, value })),
    theme: state.ed.theme ?? undefined, speed: state.ed.speed ?? undefined,
    colors: state.ed.colors ?? undefined, plan: state.ed.plan ?? undefined,
  });
  activity(`Kézi módosítás: ${edPending()} változtatás, renderelés a gépeden, API-hívás nélkül.`);
};

const timeline = createTimeline($('#timeline'), {
  video: $('#video'), screen: $('#screen'), esc, toast,
  getData: () => (state.project && state.versions.length && !$('#video').hidden && state.ed.data && !state.ed.data.error) ? state.ed.data : null,
  getPlan: () => state.ed.plan,
  setPlan: plan => { state.ed.plan = plan; edTouched(); },
  getChanges: () => state.ed.changes,
  getSpeed: () => state.ed.speed,
  record: () => edRecord(),
  undo: () => edUndo(),
  redo: () => edRedo(),
  editable: edEditable,
  sendMedia: (clips, overlays) => sendMedia(clips, overlays),
  addAudio: async (scene, offset) => {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const file = await open({ multiple: false, title: 'Hangalámondás kiválasztása',
      filters: [{ name: 'Hangfájl', extensions: ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'opus', 'flac', 'webm'] }] });
    if (file) { edRecord(); toast('Hangfájl betöltése…', 2000); send({ cmd: 'add_audio', path: String(file), scene, offset }); }
  },
  addOverlay: async (scene, offset) => {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const file = await open({ multiple: false, title: 'Fedővideó kiválasztása (pl. zöld hátteres előadó)',
      filters: [{ name: 'Videó', extensions: ['mp4', 'mov', 'webm', 'mkv', 'm4v', 'avi'] }] });
    if (file) { edRecord(); toast('Videó betöltése…', 2500); send({ cmd: 'add_overlay', path: String(file), scene, offset }); }
  },
  seek: t => seek(t),
});
edHistButtons();

/* ------------------------------------------------------------------ side panel widths
   Drag the edge between a side panel and the middle; double-click to go back to the default. */
const LS_PANELS = 'manimai.panels';
const panelDefaults = () => (window.innerWidth < 1180 ? { rail: 190, chat: 340 } : { rail: 220, chat: 400 });
let panels = (() => { try { return { ...panelDefaults(), ...JSON.parse(localStorage.getItem(LS_PANELS) || '{}') }; } catch { return panelDefaults(); } })();
function applyPanels(save = false) {
  if (!$('#app')) return;   // outside the desktop app the page is replaced by a notice
  const W = window.innerWidth, MID = 440;   // the middle keeps at least this much room
  const rail = Math.round(Math.min(Math.max(panels.rail, 160), 460, W - MID - 280));
  const chat = Math.round(Math.min(Math.max(panels.chat, 280), 820, W - MID - rail));
  $('#app').style.setProperty('--rail-w', Math.max(160, rail) + 'px');
  $('#app').style.setProperty('--chat-w', Math.max(280, chat) + 'px');
  if (save) localStorage.setItem(LS_PANELS, JSON.stringify(panels));
}
for (const [id, side] of [['#splitLeft', 'rail'], ['#splitRight', 'chat']]) {
  const el = $(id);
  el.onpointerdown = e => {
    e.preventDefault();
    el.setPointerCapture(e.pointerId);
    el.classList.add('drag'); document.body.classList.add('resizing');
    const move = ev => { panels[side] = side === 'rail' ? ev.clientX : window.innerWidth - ev.clientX; applyPanels(); };
    const up = () => {
      el.classList.remove('drag'); document.body.classList.remove('resizing');
      el.removeEventListener('pointermove', move); el.removeEventListener('pointerup', up);
      applyPanels(true);
    };
    el.addEventListener('pointermove', move); el.addEventListener('pointerup', up);
  };
  el.ondblclick = () => { panels[side] = panelDefaults()[side]; applyPanels(true); };
}
window.addEventListener('resize', () => applyPanels());
applyPanels();

/* Range sliders show their filled part in the accent colour (style.css reads --pct). */
function paintRange(r) {
  const lo = Number(r.min || 0), hi = Number(r.max || 100), v = Number(r.value);
  r.style.setProperty('--pct', (hi > lo ? (100 * (v - lo) / (hi - lo)) : 0) + '%');
}
document.addEventListener('input', e => { if (e.target.matches?.('input[type=range]')) paintRange(e.target); }, true);
new MutationObserver(muts => {
  for (const m of muts) for (const n of m.addedNodes) {
    if (n.nodeType !== 1) continue;
    if (n.matches('input[type=range]')) paintRange(n);
    n.querySelectorAll?.('input[type=range]').forEach(paintRange);
  }
}).observe(document.body, { childList: true, subtree: true });
document.querySelectorAll('input[type=range]').forEach(paintRange);

boot();
