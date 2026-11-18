// Manim AI – the window.
// Talks to the Rust side through `invoke` (setup, keychain, engine process) and receives
// the Python engine's events as `agent-event`. See engine/manim_agent/bridge.py for the protocol.
import './style.css';
import { invoke, convertFileSrc } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { marked } from 'marked';
import { checkForUpdate, openLink, APP_VERSION } from './updates.js';
import APP_ICON from '../src-tauri/icons/128x128.png?inline';

const $ = s => document.querySelector(s);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
marked.use({ renderer: { html: t => esc(t.raw ?? t.text ?? '') } });   // never render raw HTML from the model

const LS_MODEL = 'manimai.model', LS_LAST = 'manimai.lastProject', LS_ASPECT = 'manimai.aspect', LS_MODE = 'manimai.mode';
const MODELS = { 'claude-sonnet-5-5': 'Claude Sonnet 5.5', 'claude-opus-5-5': 'Claude Opus 5.5' };
const EXAMPLES = [
  'A derivált mint az érintő meredeksége, egy mozgó ponttal az x² grafikonján',
  'A Pitagorasz-tétel szemléletes bizonyítása átdarabolással',
  'Négyszögjel közelítése Fourier-sorral, tagonként',
  'Az egységkör és a szinuszfüggvény kapcsolata',
];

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
  style: null,
  pid: null,             // engine process; events from an older one are ignored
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

async function runInstall(full) {
  $('#btnInstall').disabled = true;
  $('#btnInstall').textContent = 'Telepítés folyamatban…';
  $('#setupStatus').classList.remove('err');
  $('#setupStatus').textContent = 'Telepítés folyamatban – nyugodtan hagyd futni.';
  try {
    await invoke('env_install', { full });
    state.env = await invoke('env_status');
    $('#setupStatus').textContent = 'Kész!';
    afterEnv();
  } catch (e) {
    $('#setupStatus').classList.add('err');
    $('#setupStatus').textContent = 'Nem sikerült: ' + String(e).split('\n')[0] + '\nNézd meg a Részleteket, ellenőrizd az internetkapcsolatot, majd próbáld újra.';
    $('#btnInstall').textContent = 'Újrapróbálás';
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
  }
  if (p.state === 'done') { li.classList.remove('running'); li.classList.add('done'); li.querySelector('.bar')?.setAttribute('hidden', ''); }
  if (p.state === 'error') li.classList.add('error');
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
      if (state.project) send({ cmd: 'open', project: state.project.path });
      else if (localStorage.getItem(LS_LAST)) send({ cmd: 'open', project: localStorage.getItem(LS_LAST) });
      break;
    case 'projects': renderProjects(ev.items); break;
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
      const label = ev.quality === 'low_quality' ? 'Előnézet renderelése' : 'Végső videó renderelése';
      setLive(label); working(label);
      live.render = true; live.signal = Date.now();
      updateLive('indítás');
      break;
    }
    case 'render_progress': {
      if (live) live.signal = Date.now();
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
      activity(`v${ev.version} kész – ${fmtSec(ev.duration)} videó, ${fmtDur(ev.seconds)} alatt renderelve.`, 'ok');
      addVersion(ev.version, ev.video);
      if (state.busy) setLive('Claude átnézi az előnézetet', { thinking: true });
      break;
    case 'export_done':
      working(null); clearLive();
      state.exportPath = ev.video;
      $('#exportName').textContent = 'Kész: ' + ev.video.split(/[\\/]/).pop();
      $('#exportResult').hidden = false;
      activity('A végső videó elkészült.', 'ok');
      break;
    case 'reverted':
      activity(`Visszatértünk a v${ev.version} változathoz. A következő kérésed ebből indul.`, 'ok');
      showVersion(ev.version, ev.video);
      break;
    case 'cancelled': working(null); clearLive(); endBubble(); activity('Leállítva.'); break;
    case 'code': $('#code').textContent = ev.code || '(még nincs kód)'; break;
    case 'usage': onUsage(ev); break;
    case 'style': state.style = ev.style; fillStyle(ev.style); break;
    case 'error': onError(ev.message); break;
    case 'turn_done':
      endBubble(); working(null); clearLive();
      if (ev.turn_cost) activity(`Ez a kérés: ${fmtUsd(ev.turn_cost)}, a projekt eddig összesen: ${fmtUsd(ev.project_cost)}.`, 'cost');
      if (state.project) { state.project.cost = ev.project_cost; showMeta(); }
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
  $('#messages .chat-hint')?.remove();
  $('#messages').appendChild(el);
  live = { el, base, extra: '', start: Date.now(), thinking };
  paintLive(); scrollChat();
}
function updateLive(extra) { if (live) { live.extra = extra; paintLive(); } }
function paintLive() {
  if (!live) return;
  live.el.textContent = live.extra ? `${live.base}: ${live.extra}` : `${live.base}…`;
  const silent = live.render ? (Date.now() - live.signal) / 1000 : 0;
  if (silent > 15) live.el.append(` (${fmtClock(silent)} óta nincs jel a renderelőtől – a Renderelési naplóban látszik, mi történt utoljára)`);
  const time = document.createElement('span'); time.className = 'clock';
  time.textContent = fmtClock((Date.now() - live.start) / 1000);
  live.el.append(time);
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
function renderProjects(items) {
  const ul = $('#projects');
  ul.innerHTML = '';
  for (const p of items) {
    const li = document.createElement('li');
    li.innerHTML = `${esc(p.title)}<small>${p.versions.length ? p.versions.length + ' változat' : 'még üres'}</small>`;
    li.title = p.title;
    li.dataset.path = p.path;
    li.classList.toggle('active', state.project?.path === p.path);
    li.onclick = () => { if (state.busy) return toast('Várd meg, amíg elkészül, vagy nyomd meg a Leállítás gombot.'); send({ cmd: 'open', project: p.path }); };
    ul.appendChild(li);
  }
}

function onOpened(p) {
  state.project = p;
  localStorage.setItem(LS_LAST, p.path);
  document.querySelectorAll('#projects li').forEach(li => li.classList.toggle('active', li.dataset.path === p.path));
  $('#title').value = p.title;
  $('#modeExplain').checked = (p.mode || 'explain') === 'explain';
  showMeta();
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
    send({ cmd: 'new', title: text.split('\n')[0].slice(0, 60), aspect: state.newAspect, mode: state.newMode });
    return;
  }
  userMsg(text);
  $('#messages').lastChild.scrollIntoView({ block: 'end' });
  setLive('Claude gondolkodik', { thinking: true });
  send({ cmd: 'send', text });
}

/* ------------------------------------------------------------------ stage */
function showEmpty() {
  $('#video').hidden = true; $('#video').removeAttribute('src');
  $('#empty').hidden = false;
  $('#aspects').hidden = !!state.project;
  $('#lanes').hidden = true; $('#laneToggle').hidden = true;
  if (!state.project) $('#modeExplain').checked = state.newMode === 'explain';
  setScreenAspect('16:9');          // the start screen stays wide; videos take the project's shape
  if (!state.project) showMeta();
  document.querySelectorAll('#aspects button').forEach(b => b.classList.toggle('on', b.dataset.aspect === state.newAspect));
  $('#versions').hidden = true; $('#exportBar').hidden = true;
  $('#drawers').hidden = !state.project;
  $('#code').textContent = '';
  if (!$('#messages').children.length) {
    $('#messages').innerHTML = '<p class="chat-hint">Írd le lent, mit szeretnél látni. Minden kérés után elkészül egy gyors előnézet, amit aztán finomíthatunk.</p>';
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
  setScreenAspect(state.project?.aspect);
  const lanes = state.project?.aspect === '9:16';
  $('#laneToggle').hidden = !lanes;
  $('#lanes').hidden = !lanes || !$('#showLanes').checked;
  v.play().catch(() => {});
  $('#versions').hidden = false; $('#exportBar').hidden = false; $('#drawers').hidden = false;
  renderChips();
  if ($('#codeDrawer').open) send({ cmd: 'code', version: n });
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
  state.project = null;
  localStorage.removeItem(LS_LAST);
  $('#title').value = ''; $('#messages').innerHTML = ''; state.versions = [];
  document.querySelectorAll('#projects li').forEach(li => li.classList.remove('active'));
  showEmpty();
  $('#input').focus();
};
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
  showEmpty();
};

const fmtUsd = n => {
  const v = Number(n || 0);
  return (v < 0.01 ? v.toFixed(4) : v < 1 ? v.toFixed(3) : v.toFixed(2)).replace('.', ',') + ' $';
};
const fmtTok = n => (n >= 1000 ? (n / 1000).toFixed(1).replace('.', ',') + 'k' : String(n || 0));

$('#showLanes').onchange = () => { $('#lanes').hidden = !$('#showLanes').checked; };
$('#modeExplain').onchange = () => {
  const mode = $('#modeExplain').checked ? 'explain' : 'clean';
  if (state.project) {
    state.project.mode = mode;
    send({ cmd: 'set_mode', mode });
    activity(mode === 'explain'
      ? 'Magyarázó mód: a következő módosítástól cím, lépésenkénti feliratok és összegzés is lesz.'
      : 'Csak animáció mód: a következő módosítástól nem lesz magyarázó szöveg, csak a matematikai jelölések.');
  } else {
    state.newMode = mode; localStorage.setItem(LS_MODE, mode);
  }
};

boot();
