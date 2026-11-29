// Manim AI – Studio Window.
// Talks to Rust via `invoke` (setup, keychain, engine process, file helpers) and receives
// Python engine events as `agent-event`. See engine/manim_agent/bridge.py for the protocol.
import './style.css';
import { invoke, convertFileSrc } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { marked } from 'marked';
import { checkForUpdate, openLink, APP_VERSION } from './updates.js';
import { createTimeline } from './timeline.js';
import { icon, hydrateIcons } from './icons.js';
import APP_ICON from '../src-tauri/icons/128x128.png?inline';

const $ = s => document.querySelector(s);
const $$ = s => document.querySelectorAll(s);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
marked.use({ renderer: { html: t => esc(t.raw ?? t.text ?? '') } });

const LS_MODEL = 'manimai.model', LS_LAST = 'manimai.lastProject', LS_ASPECT = 'manimai.aspect',
      LS_MODE = 'manimai.mode', LS_OPTS = 'manimai.options', LS_COLORS = 'manimai.colors',
      LS_PANELS = 'manimai.panels', LS_PREVIEW_H = 'manimai.previewH', LS_QUALITY = 'manimai.quality';

const MODELS = { 'claude-sonnet-5-5': 'Claude Sonnet 5.5', 'claude-opus-5-5': 'Claude Opus 5.5' };
// Shared-key proxy (proxy/README.md). Invite codes (`mai_…`) go through it; own API keys go straight
// to Anthropic. Set this to the URL `npm run deploy` printed (no trailing slash).
const PROXY_URL = 'https://manim-ai-proxy.manim-ai-krisz.workers.dev';
const INVITE_PREFIX = 'mai_';
const ASPECT_RATIO_NUM = { '16:9': [16, 9], '9:16': [9, 16], '1:1': [1, 1], '4:3': [4, 3] };
const QUALITY_SHORT = { m: 720, h: 1080, p: 1440, k: 2160 };
const PLAY_RATES = [0.5, 1, 1.5, 2];

const TEMPLATES = [
  { cat: 'Analízis', text: 'A derivált mint az érintő meredeksége, egy mozgó ponttal az x² grafikonján' },
  { cat: 'Analízis', text: 'Határozott integrál szemléltetése Riemann-összegekkel (téglalapok számának növelése)' },
  { cat: 'Geometria', text: 'A Pitagorasz-tétel szemléletes bizonyítása átdarabolással' },
  { cat: 'Geometria', text: 'Az egységkör és a szinuszfüggvény kapcsolata élő kivetítéssel' },
  { cat: 'Algebra', text: 'Másodfokú egyenlet megoldóképletének levezetése teljes négyzetté alakítással' },
  { cat: 'Algebra', text: '2×2-es mátrix lineáris transzformációja a koordinátarács deformálásával' },
  { cat: 'Fizika', text: 'Négyszögjel közelítése Fourier-sorral, tagonként összeadva' },
  { cat: 'Fizika', text: 'Ferde hajítás pályagörbéje és sebességvektor-felbontása' },
];

const QUICK_REFINES = [
  'Legyenek nagyobbak és olvashatóbbak a feliratok',
  'Lassítsd le kicsit az átmeneteket, hagyj több időt olvasni',
  'Emeld ki jobban a végeredményt egy kerettel',
  'Legyen letisztultabb az elrendezés, több üres térrel',
];

const LATEX_SNIPPETS = [
  ['\\frac{a}{b}', '\\frac{a}{b}', 'Tört'],
  ['\\sqrt{x}', '\\sqrt{}', 'Gyök'],
  ['x^2', '^{}', 'Kitevő'],
  ['a_1', '_{}', 'Index'],
  ['·', '\\cdot ', 'Szorzáspont'],
  ['±', '\\pm ', 'Plusz-mínusz'],
  ['≠', '\\ne ', 'Nem egyenlő'],
  ['≤', '\\le ', 'Kisebb egyenlő'],
  ['≥', '\\ge ', 'Nagyobb egyenlő'],
  ['→', '\\to ', 'Tart / nyíl'],
  ['vec', '\\vec{}', 'Vektor'],
  ['α', '\\alpha', 'Alfa'],
  ['π', '\\pi', 'Pi'],
  ['∞', '\\infty', 'Végtelen'],
  ['∑', '\\sum_{i=1}^{n}', 'Szumma'],
  ['∫', '\\int_{a}^{b}', 'Integrál'],
];

const THEMES = {
  settings: { name: 'Beállítások szerint' },
  dark: { name: 'Sötét', background: '#000000', text_color: '#FFFFFF', palette: ['#58C4DD', '#F7D96F', '#FC6255'] },
  board: { name: 'Krétatábla', background: '#1F3A2E', text_color: '#F2F2EC', palette: ['#9CDCEB', '#F7D96F', '#FF8080'] },
  light: { name: 'Világos', background: '#FFFFFF', text_color: '#1A1E26', palette: ['#236B8E', '#C78D46', '#CF5044'] },
  paper: { name: 'Papír', background: '#F5F0E6', text_color: '#2B2B2B', palette: ['#236B8E', '#699C52', '#CF5044'] },
};
const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const PAL_FIELDS = [['background', 'Háttér'], ['text_color', 'Szöveg'], [0, 'Fő objektumok'], [1, 'Másodlagos'], [2, 'Kiemelés']];

function loadOpts() {
  try { const o = JSON.parse(localStorage.getItem(LS_OPTS) || '{}') || {}; delete o.level; return o; } catch { return {}; }
}
function loadColors() {
  try { const c = JSON.parse(localStorage.getItem(LS_COLORS) || 'null'); return c?.palette ? c : null; } catch { return null; }
}

const state = {
  model: localStorage.getItem(LS_MODEL) || 'claude-sonnet-5-5',
  project: null,
  projects: [],
  projFilter: '',
  versions: [],
  viewing: null,
  busy: false,
  bubble: null,
  pendingFirst: null,
  exportPath: null,
  quality: localStorage.getItem(LS_QUALITY) || 'h',
  newAspect: localStorage.getItem(LS_ASPECT) || '16:9',
  newMode: localStorage.getItem(LS_MODE) || 'explain',
  newOpts: loadOpts(),
  newColors: loadColors(),
  ideaCat: 'Mind',
  style: null,
  dock: 'timeline',       // timeline | editor | code | export | log
  theater: false,
  loop: false,
  lanesOn: true,
  playRateIdx: 1,
  // manual editor
  ed: {
    data: null, tab: 'text', changes: new Map(), theme: null, speed: null, colors: null, plan: null,
    search: '', sceneFilter: null, changedOnly: false, activeFormulaInput: null,
  },
  // direct code editor
  code: { saved: '', current: '', version: null, loaded: false, error: '' },
  logHasError: false,
  scriptImportTarget: 'chat',
  pid: null,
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
const videoUrl = path => convertFileSrc(path) + '?t=' + Date.now();
const fmtSec = s => (s == null ? '?' : (Math.round(s * 10) / 10).toString().replace('.', ',') + ' mp');
const fmtClock = s => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const fmtTimecode = s => {
  if (!Number.isFinite(s) || s < 0) s = 0;
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0').replace('.', ',')}`;
};
const fmtDur = s => (s == null ? '?' : s < 60 ? fmtSec(s) : `${Math.floor(s / 60)} perc ${Math.round(s % 60)} mp`);
const fmtKb = n => `${(n / 1024).toFixed(1).replace('.', ',')} kB`;
const fmtBytes = b => b >= 1048576 ? `${(b / 1048576).toFixed(1).replace('.', ',')} MB` : `${Math.max(1, Math.round(b / 1024))} kB`;
const fmtUsd = n => {
  const v = Number(n || 0);
  return (v < 0.01 ? v.toFixed(4) : v < 1 ? v.toFixed(3) : v.toFixed(2)).replace('.', ',') + ' $';
};
const fmtTok = n => (n >= 1000 ? (n / 1000).toFixed(1).replace('.', ',') + 'k' : String(n || 0));

function resolutionFor(aspect, quality) {
  const [aw, ah] = ASPECT_RATIO_NUM[aspect] || [16, 9];
  const shortPx = QUALITY_SHORT[quality] || 1080;
  const even = x => Math.round(x / 2) * 2;
  return aw >= ah ? `${even(shortPx * aw / ah)} × ${even(shortPx)}` : `${even(shortPx)} × ${even(shortPx * ah / aw)}`;
}

/* ------------------------------------------------------------------ boot & setup */
async function boot() {
  hydrateIcons();
  $('#ver').textContent = 'v' + APP_VERSION;
  $('#logo').src = APP_ICON;
  $('#setupLogo').src = APP_ICON;
  initTemplates();
  initLatexBar();
  initQuickChips();
  selectQuality(state.quality);

  if (!window.__TAURI_INTERNALS__) {
    document.body.innerHTML = '<p style="padding:24px">Ez az oldal a Manim AI asztali alkalmazásban fut.</p>';
    return;
  }
  await listen('setup-progress', e => onSetupProgress(e.payload));
  await listen('agent-event', e => onEvent(e.payload));
  state.env = await invoke('env_status');
  if (state.env.ready) return afterEnv();
  showSetup();
  if (state.env.engine_outdated) {
    $('#setupLead').textContent = 'Frissült az alkalmazás – frissítem a motort is. Ez csak egy-két perc.';
    for (const s of ['python', 'tex']) document.querySelector(`[data-step="${s}"]`).classList.add('done');
    runInstall(false);
  }
}

function showSetup() {
  $('#setup').hidden = false; $('#app').hidden = true;
  $('#setupInstall').hidden = false; $('#setupKey').hidden = true;
}

const SETUP_STEPS = { python: [10, 40], packages: [30, 120], tex: [50, 300], test: [10, 40] };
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
  $('#btnInstall span').textContent = 'Telepítés folyamatban…';
  $('#setupStatus').classList.remove('err');
  $('#setupStatus').textContent = 'Telepítés folyamatban – nyugodtan hagyd futni.';
  try {
    await invoke('env_install', { full });
    state.env = await invoke('env_status');
    $$('.steps li').forEach(li => li.classList.add('done'));
    paintSetup(); clearInterval(setupRun.timer);
    $('#setupStatus').textContent = 'Kész!';
    afterEnv();
  } catch (e) {
    $('#setupStatus').classList.add('err');
    $('#setupStatus').textContent = 'Nem sikerült: ' + String(e).split('\n')[0] + '\nNézd meg a Részleteket, ellenőrizd az internetkapcsolatot, majd próbáld újra.';
    $('#btnInstall span').textContent = 'Újrapróbálás';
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
    showKeyForm(!PROXY_URL);   // sign-up needs the shared server; without it only the key form makes sense
    return;
  }
  $('#setup').hidden = true; $('#app').hidden = false;
  if (!state.project) showEmpty();
  startEngine();
  checkForUpdate().then(u => {
    if (!u) return;
    const box = $('#update');
    box.innerHTML = `${esc(u.message || 'Új verzió érhető el')} <b>v${esc(u.version)}</b><button class="small">${icon('download')}<span>Letöltés</span></button>`;
    box.querySelector('button').onclick = () => openLink(u.url);
    box.hidden = false;
  });
}

const fmtLimit = x => x == null ? 'korlátlan' : '$' + Number(x).toFixed(2).replace('.', ',');

/** The invite code's owner and remaining budget from the proxy: {info} or {problem}. */
async function inviteInfo(code) {
  if (!PROXY_URL) return { problem: 'Ebben a verzióban nincs beállítva a közös szerver, ezért a meghívókód nem használható.' };
  const r = await fetch(PROXY_URL + '/v1/me', { headers: { 'x-api-key': code } }).catch(() => null);
  if (!r) return { problem: 'Nem érem el a közös szervert. Van internetkapcsolat?' };
  if (r.status === 401) return { problem: 'Ez a meghívókód nem érvényes. Másold be újra pontosan.' };
  if (r.status === 403) return { problem: 'Ezt a meghívókódot letiltották.' };
  if (!r.ok) return { problem: `A közös szerver hibát jelzett (${r.status}). Próbáld újra később.` };
  return { info: await r.json() };
}

function budgetText(i) {
  return `Mai keret: ${fmtLimit(i.today_usd)} / ${fmtLimit(i.daily_usd)}, havi: ${fmtLimit(i.month_usd)} / ${fmtLimit(i.monthly_usd)}.`;
}

/** First-run window: sign-up (name + group code) or pasting an invite code / own API key. */
function showKeyForm(keyForm) {
  $('#signupForm').hidden = keyForm; $('#keyForm').hidden = !keyForm;
  $('#backToSignup').hidden = !PROXY_URL;
  (keyForm ? $('#keyInput') : $('#signupName')).focus();
}

/** Self sign-up on the shared server: it creates this person's invite code, which goes straight into the keychain. */
async function signup() {
  const st = $('#signupStatus'), btn = $('#btnSignup');
  const name = $('#signupName').value.replace(/\s+/g, ' ').trim(), group = $('#signupGroup').value.trim();
  const problem = m => { st.classList.add('err'); st.textContent = m; };
  st.classList.remove('err');
  if (!name.includes(' ') || name.length < 5) return problem('Add meg a teljes neved (vezetéknév és keresztnév).');
  if (!group) return problem('Add meg a csoportkódot.');
  btn.disabled = true; st.textContent = 'Hozzáférés létrehozása…';
  try {
    const r = await fetch(PROXY_URL + '/v1/register', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ name, group_code: group }),
    }).catch(() => null);
    if (!r) return problem('Nem érem el a közös szervert. Van internetkapcsolat?');
    const j = await r.json().catch(() => ({}));
    if (!r.ok || !j.code) {
      const msg = (j.error && j.error.message) || `A közös szerver hibát jelzett (${r.status}).`;
      return problem(msg.replace(/^\[manimai:\w+\]\s*/, ''));
    }
    await invoke('set_api_key', { key: j.code });
    $('#signupGroup').value = '';
    st.textContent = `Kész, ${j.name}! Napi keret: ${fmtLimit(j.daily_usd)}, havi: ${fmtLimit(j.monthly_usd)}.`;
    toast(`Üdv, ${j.name}! A hozzáférésed elkészült.`);
    afterEnv();
  } finally {
    btn.disabled = false;
  }
}

/** After a revoked / unknown invite code: forget it and show the sign-up window again. */
async function reRegister() {
  await invoke('agent_stop').catch(() => {});
  await invoke('delete_api_key').catch(() => {});
  afterEnv();
}

async function verifyKey(key) {
  if (key.startsWith(INVITE_PREFIX)) return (await inviteInfo(key)).problem || null;
  const r = await fetch('https://api.anthropic.com/v1/models?limit=1', {
    headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' },
  }).catch(() => null);
  if (!r) return 'Nem érem el az Anthropic szerverét. Van internetkapcsolat?';
  if (r.status === 401) return 'Ez a kulcs nem érvényes. Másold be újra a console.anthropic.com oldalról.';
  if (r.status === 403) return 'A kulcs érvényes, de nincs jogosultsága. Nézd meg a fiókod beállításait.';
  return null;
}

async function saveKey(input, statusEl) {
  const key = input.value.trim();
  if (!key) return false;
  const invite = key.startsWith(INVITE_PREFIX);
  statusEl.classList.remove('err'); statusEl.textContent = invite ? 'Meghívókód ellenőrzése…' : 'Kulcs ellenőrzése…';
  let problem, info;
  if (invite) ({ problem, info } = await inviteInfo(key));
  else problem = await verifyKey(key);
  if (problem) { statusEl.classList.add('err'); statusEl.textContent = problem; return false; }
  await invoke('set_api_key', { key });
  input.value = '';
  statusEl.textContent = info ? `Elmentve. Szia, ${info.name}! ${budgetText(info)}` : 'Elmentve.';
  return true;
}

/* ------------------------------------------------------------------ engine */
async function startEngine() {
  syncModelUI();
  try {
    state.pid = await invoke('agent_start', { model: state.model, proxyUrl: PROXY_URL || null });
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

function syncModelUI() {
  $('#modelQuick').value = state.model;
  $('#modelSelect').value = state.model;
}

function setModel(model) {
  if (!model || model === state.model) return;
  state.model = model;
  localStorage.setItem(LS_MODEL, model);
  syncModelUI();
  send({ cmd: 'set_model', model });
  toast('Aktív modell: ' + (MODELS[model] || model), 2200);
}

function onEvent(ev) {
  switch (ev.type) {
    case 'ready':
      if (ev.engine_version !== APP_VERSION) {
        activity(`A háttérmotor régi verziója fut (${ev.engine_version || '?'}, az alkalmazás v${APP_VERSION}). Telepítsd újra a környezetet.`, 'err', 'Újratelepítés', () => $('#btnRepair').click());
      }
      send({ cmd: 'list' });
      send({ cmd: 'get_style' });
      if (state.project) send({ cmd: 'open', project: state.project.path });
      else if (localStorage.getItem(LS_LAST)) send({ cmd: 'open', project: localStorage.getItem(LS_LAST) });
      break;
    case 'projects': state.projects = ev.items || []; renderProjects(); break;
    case 'project_deleted':
      if (ev.was_open) startNewProject();
      if (localStorage.getItem(LS_LAST) === ev.project) localStorage.removeItem(LS_LAST);
      toast('A projekt véglegesen törölve.', 4000);
      break;
    case 'project_exported': {
      const mb = (ev.size / 1048576).toFixed(1).replace('.', ',');
      toast(`Projekt elmentve (${mb} MB): ${ev.path}`, 6000);
      break;
    }
    case 'project_imported':
      toast(`Projekt betöltve: ${ev.title}`, 3500);
      break;
    case 'project_duplicated':
      toast(`Másolat létrehozva: ${ev.title}`, 3500);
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
      state.logHasError = false;
      updateDockBadges();
      if (live && !live.thinking) clearLive(`${live.base}: kész${live.extra ? ' (' + live.extra + ')' : ''}.`);
      const label = ev.manual ? 'Helyi renderelés (0 $)' : ev.quality === 'low_quality' ? 'Előnézet renderelése' : 'Végső videó renderelése';
      setLive(label); working(label);
      live.render = true; live.signal = Date.now();
      updateLive('indítás');
      updateStepper();
      break;
    }
    case 'render_progress': {
      if (live) { live.signal = Date.now(); const pc = renderPct(ev); if (pc != null || ev.phase === 'import') live.pct = pc ?? live.pct; }
      const t = progressText(ev);
      updateLive(t); working(live?.base, t, live?.pct);
      break;
    }
    case 'render_log': appendLog(ev.line); break;
    case 'render_failed':
      working(null); clearLive();
      state.logHasError = true; updateDockBadges();
      activity('Hiba: ' + ev.error + ' – javítom.', 'warn');
      break;
    case 'render_done':
      working(null); clearLive();
      activity(`v${ev.version} kész – ${fmtSec(ev.duration)} videó, ${fmtDur(ev.seconds)} alatt renderelve${ev.manual ? ', API-költség nélkül' : ''}.`, 'ok');
      addVersion(ev.version, ev.video);
      send({ cmd: 'tweaks' });
      if (state.busy && !ev.manual) setLive('Claude átnézi az előnézetet', { thinking: true });
      updateStepper();
      break;
    case 'export_done':
      working(null); clearLive();
      state.exportPath = ev.video;
      if (state.project && Array.isArray(ev.exports)) state.project.exports = ev.exports;
      $('#exportName').textContent = 'Kész: ' + ev.video.split(/[\\/]/).pop();
      $('#exportResult').hidden = false;
      renderExportPanel();
      activity(ev.audio ? 'A végső videó elkészült, a hangsávval együtt.' : 'A végső videó elkészült.', 'ok');
      toast('Végső videó elkészült!', 4000);
      updateStepper();
      break;
    case 'audio_added':
      toast('Hang hozzáadva: ' + ev.clip.name);
      setDock('timeline');
      timeline.select({ type: 'clip', id: ev.clip.id });
      break;
    case 'overlay_added':
      toast('Fedővideó hozzáadva: ' + ev.overlay.name + (ev.overlay.link ? ' (hangja a hangsávra került)' : ''));
      setDock('timeline');
      timeline.select({ type: 'overlay', id: ev.overlay.id });
      break;
    case 'audio_failed': toast('A médiafájlt nem tudtam betölteni: ' + ev.error, 7000); break;
    case 'reverted':
      activity(`Visszatértünk a v${ev.version} változathoz. A következő kérésed ebből indul.`, 'ok');
      showVersion(ev.version, ev.video);
      send({ cmd: 'tweaks' });
      send({ cmd: 'code', version: ev.version });
      break;
    case 'tweaks':
      if (state.ed.data?.hash !== ev.hash) edReset();
      state.ed.data = ev;
      renderEditor();
      renderExportPanel();
      updateTransport();
      break;
    case 'manual_done':
      if (ev.changed) { edReset(); send({ cmd: 'list' }); if (state.dock === 'code') send({ cmd: 'code', version: state.viewing }); }
      else toast('Nincs mit módosítani: minden érték a régi.');
      renderEditor();
      break;
    case 'manual_failed':
      working(null); clearLive();
      state.logHasError = true; updateDockBadges();
      activity('A kézi módosítás nem sikerült, a projekt változatlan maradt: ' + ev.error, 'err');
      break;
    case 'code':
      onCodeLoaded(ev);
      break;
    case 'code_saved':
      state.code.error = '';
      if (ev.changed) {
        state.code.saved = ev.code ?? state.code.current;
        state.code.current = state.code.saved;
        send({ cmd: 'list' });
        toast('Kód elmentve és helyben renderelve (API-költség nélkül).');
      } else {
        toast('A kód nem változott.');
      }
      renderCodePanel();
      break;
    case 'code_failed':
      working(null); clearLive();
      state.code.error = ev.error || 'Ismeretlen renderelési hiba.';
      state.logHasError = true;
      renderCodePanel();
      updateDockBadges();
      toast('A kód renderelése sikertelen – nézd meg a hibát a Kód fülön.', 6000);
      break;
    case 'cancelled': working(null); clearLive(); endBubble(); activity('Leállítva.'); break;
    case 'usage': onUsage(ev); break;
    case 'style': state.style = ev.style; fillStyle(ev.style); if (!state.project) renderStarter(); break;
    case 'error': onError(ev.message); break;
    case 'turn_done':
      endBubble(); working(null); clearLive();
      if (ev.turn_cost) activity(`Ez a kérés: ${fmtUsd(ev.turn_cost)}, projekt összesen: ${fmtUsd(ev.project_cost)}.`, 'cost');
      if (state.project) { state.project.cost = ev.project_cost; showMeta(); }
      if (state.versions.length) {
        send({ cmd: 'tweaks' });
        if (state.dock === 'code') send({ cmd: 'code', version: state.viewing });
      }
      updateStepper();
      renderQuickChips();
      break;
    case 'stderr': appendLog(ev.line); break;
    case 'exited': if (ev.pid === state.pid) { state.pid = null; engineDown(); } break;
  }
}

function onError(message) {
  working(null); endBubble(); clearLive();
  const m = String(message);
  state.logHasError = true; updateDockBadges();
  // the shared-key proxy's own errors carry a Hungarian message after a [manimai:code] tag
  const proxy = m.match(/\[manimai:(\w+)\]\s*([^'"\n}]+)/);
  if (proxy) activity(proxy[2].trim(), 'err', ...(proxy[1] === 'bad_code' || proxy[1] === 'revoked' ? ['Újra regisztrálok', reRegister] : []));
  else if (/authentication|401|invalid x-api-key/i.test(m)) activity('Az API-kulcs nem működik.', 'err', 'Beállítások', openSettings);
  else if (/credit balance|billing/i.test(m)) activity('Elfogyott az API-egyenleg. Tölts fel a console.anthropic.com oldalon.', 'err');
  else if (/overloaded|529|rate.?limit|429/i.test(m)) activity('Az API most túlterhelt. Próbáld újra egy perc múlva.', 'err');
  else activity(m.split('\n')[0], 'err');
  appendLog(m);
}

/* ------------------------------------------------------------------ live status */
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
  if (silent > 15) text += ` (${fmtClock(silent)} óta nincs jel – nézd meg a Naplót)`;
  q('.txt').textContent = text;
  q('.clock').textContent = fmtClock((Date.now() - live.start) / 1000);
  const bar = q('.pbar');
  bar.hidden = !live.render;
  const known = live.pct != null;
  bar.classList.toggle('indet', !known);
  q('.pbar i').style.width = known ? live.pct + '%' : '';
  if (known) bar.setAttribute('aria-valuenow', String(live.pct)); else bar.removeAttribute('aria-valuenow');
  q('.pct').hidden = !live.render || !known;
  q('.pct').textContent = known ? live.pct + '%' : '';
}
function renderPct(p) {
  if (p.phase === 'overlay' && p.pct != null) return Math.min(99, p.pct);
  if (p.phase === 'combine' || p.phase === 'audio' || p.phase === 'overlay') return 99;
  if (!p.anims) return null;
  const done = (p.phase === 'animate' || p.phase === 'wait') ? (p.anim - 1) + (p.pct ?? 0) / 100 : p.anim;
  return Math.max(0, Math.min(99, Math.floor(100 * done / p.anims)));
}
function clearLive(finalText) {
  if (!live) return;
  if (finalText) { live.el.className = 'act'; live.el.textContent = finalText; } else live.el.remove();
  live = null;
}
setInterval(paintLive, 1000);

function progressText(p) {
  const n = p.anims ? `${p.anim}/${p.anims}.` : `${p.anim}.`;
  let t;
  switch (p.phase) {
    case 'import': t = 'Manim betöltése'; break;
    case 'build': t = 'objektumok előkészítése'; break;
    case 'tex': t = `${p.tex}. képlet fordítása: ${p.detail}`; break;
    case 'text': t = `szöveg előkészítése: „${p.detail}”`; break;
    case 'animate': t = `${n} animáció (${p.detail}), ${p.pct ?? 0}%`; break;
    case 'wait': t = `${n} várakozás (${p.detail}), ${p.pct ?? 0}%`; break;
    case 'combine': t = 'videó összefűzése'; break;
    case 'audio': t = 'hangsáv keverése'; break;
    case 'overlay': t = `fedővideó és hang illesztése${p.pct != null ? ', ' + p.pct + '%' : ''}`; break;
    default: t = p.phase || 'renderelés';
  }
  if (p.video_s && p.phase !== 'import') t += `, ${fmtSec(p.video_s)} kész`;
  return t;
}
function appendLog(line) {
  const log = $('#renderLog');
  log.textContent += line + '\n';
  if (log.textContent.length > 80000) log.textContent = log.textContent.slice(-50000);
  log.scrollTop = log.scrollHeight;
}

/* ------------------------------------------------------------------ projects sidebar */
function renderProjects() {
  const ul = $('#projects');
  ul.innerHTML = '';
  const q = state.projFilter.trim().toLowerCase();
  const items = q ? state.projects.filter(p => (p.title || '').toLowerCase().includes(q)) : state.projects;
  if (!items.length) {
    const li = document.createElement('li');
    li.className = 'projects-empty';
    li.textContent = q ? 'Nincs találat.' : 'Még nincs projekted.\nKezdj egy újat fentről!';
    ul.appendChild(li);
    return;
  }
  items.forEach((p, i) => {
    if (i > 0 && items[i - 1].pinned && !p.pinned) ul.appendChild(Object.assign(document.createElement('li'), { className: 'sep', role: 'separator' }));
    const li = document.createElement('li');
    li.className = (p.pinned ? 'pinned' : '') + (state.project?.path === p.path ? ' active' : '');
    li.dataset.path = p.path;
    li.title = `${p.title} (${p.aspect || '16:9'})`;
    li.innerHTML =
      `<span class="p-name"><span class="p-title">${esc(p.title)}</span>` +
      `<span class="p-meta"><span class="p-ar">${esc(p.aspect || '16:9')}</span><span>${p.versions.length ? p.versions.length + ' változat' : 'üres'}</span></span></span>` +
      `<span class="p-tools">` +
      `<button type="button" class="pin" title="${p.pinned ? 'Kitűzés megszüntetése' : 'Kitűzés felülre'}" aria-label="Kitűzés">${icon(p.pinned ? 'pinFilled' : 'pin')}</button>` +
      `<button type="button" class="dup" title="Projekt duplikálása" aria-label="Duplikálás">${icon('duplicate')}</button>` +
      `<button type="button" class="del" title="Projekt törlése" aria-label="Törlés">${icon('trash')}</button></span>`;
    li.onclick = () => { if (state.busy) return toast('Várd meg, amíg elkészül, vagy nyomd meg a Leállítás gombot.'); send({ cmd: 'open', project: p.path }); };
    li.querySelector('.pin').onclick = e => { e.stopPropagation(); send({ cmd: 'pin', project: p.path, pinned: !p.pinned }); };
    li.querySelector('.dup').onclick = e => {
      e.stopPropagation();
      if (state.busy) return toast('Várd meg, amíg az aktuális folyamat befejeződik.');
      send({ cmd: 'duplicate_project', project: p.path });
    };
    li.querySelector('.del').onclick = async e => {
      e.stopPropagation();
      if (state.busy && state.project?.path === p.path) return toast('Ez a projekt most dolgozik. Állítsd le, aztán töröld.');
      const { ask } = await import('@tauri-apps/plugin-dialog');
      const n = p.versions.length;
      const ok = await ask(`Véglegesen törlöd a(z) „${p.title}” projektet?\n\nA teljes mappája törlődik${n ? ` (${n} változat, az előnézetek, hangok és exportált videók is)` : ''}. Ez nem vonható vissza.`,
        { title: 'Projekt törlése', kind: 'warning', okLabel: 'Végleges törlés', cancelLabel: 'Mégse' });
      if (!ok) return;
      if (state.project?.path === p.path) { startNewProject(); $('#video').load(); }   // release the open video file
      send({ cmd: 'delete_project', project: p.path });
    };
    ul.appendChild(li);
  });
}

$('#projSearch').oninput = e => { state.projFilter = e.target.value; renderProjects(); };

function onOpened(p) {
  state.project = p;
  $('#app').classList.remove('no-chat');
  localStorage.setItem(LS_LAST, p.path);
  renderProjects();
  $('#title').value = p.title;
  $('#stageTools').hidden = false;
  showMeta();
  state.ed.data = null; state.ed.search = ''; state.ed.sceneFilter = null; state.ed.changedOnly = false;
  $('#edSearch').value = ''; $('#edChangedOnly').classList.remove('on');
  edReset();
  state.code = { saved: '', current: '', version: null, loaded: false, error: '' };
  state.logHasError = false;
  $('#messages').innerHTML = '';
  $('#exportResult').hidden = true;
  $('#renderLog').textContent = '';
  state.versions = [...(p.versions || [])];
  renderHistory(p.history || []);
  renderChips();
  if (p.versions.length) {
    send({ cmd: 'tweaks' });
    showVersion(p.versions.at(-1), p.latest_video);
  } else {
    showEmpty();
  }
  renderExportPanel();
  updateStepper();
  renderQuickChips();
  if (state.pendingFirst) { const t = state.pendingFirst; state.pendingFirst = null; submit(t); }
}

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
        decorateCodeBlocks(el);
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

function decorateCodeBlocks(container) {
  container.querySelectorAll('pre').forEach(pre => {
    if (pre.querySelector('.msg-copy')) return;
    const btn = document.createElement('button');
    btn.type = 'button'; btn.className = 'ghost small msg-copy';
    btn.innerHTML = icon('copy', 'ico-xs');
    btn.title = 'Kód másolása';
    btn.onclick = () => {
      const code = pre.querySelector('code')?.textContent ?? pre.textContent;
      navigator.clipboard?.writeText(code).then(() => toast('Kód vágólapra másolva.', 2000));
    };
    pre.appendChild(btn);
  });
}

/* ------------------------------------------------------------------ workflow stepper & dock */
function updateStepper() {
  const hasProj = !!state.project;
  const hasVid = hasProj && state.versions.length > 0;
  const hasExp = hasProj && (state.project.exports?.length > 0 || !!state.exportPath);
  let active = 'script';
  if (hasProj && state.busy) active = 'generate';
  else if (hasVid && state.dock === 'export') active = 'export';
  else if (hasVid) active = 'edit';
  else if (hasProj) active = 'generate';

  const order = ['script', 'generate', 'edit', 'export'];
  const activeIdx = order.indexOf(active);
  $$('#stepper .step-pill').forEach(b => {
    const s = b.dataset.step;
    const idx = order.indexOf(s);
    b.classList.toggle('active', s === active);
    b.classList.toggle('done', idx < activeIdx || (s === 'export' && hasExp));
    b.disabled = (s === 'edit' || s === 'export') && !hasVid;
  });
}

$('#stepper').onclick = e => {
  const b = e.target.closest('.step-pill');
  if (!b || b.disabled) return;
  const s = b.dataset.step;
  if (s === 'script') { if (!state.project) $('#starterPrompt').focus(); else $('#input').focus(); }
  else if (s === 'generate') $('#input').focus();
  else if (s === 'edit') setDock(state.dock === 'editor' ? 'timeline' : 'editor');
  else if (s === 'export') setDock('export');
};

function setDock(name) {
  state.dock = name;
  $$('#dockTabs .dock-tab').forEach(b => {
    const on = b.dataset.dock === name;
    b.classList.toggle('on', on);
    b.setAttribute('aria-selected', String(on));
  });
  $$('.dock-panel').forEach(p => { p.hidden = p.dataset.panel !== name; });
  if (name === 'timeline') timeline.render();
  if (name === 'editor') renderEditor();
  if (name === 'code' && state.project && !state.code.loaded) send({ cmd: 'code', version: state.viewing });
  if (name === 'export') renderExportPanel();
  if (name === 'log') { state.logHasError = false; updateDockBadges(); }
  updateStepper();
}

$('#dockTabs').onclick = e => {
  const b = e.target.closest('.dock-tab');
  if (b) setDock(b.dataset.dock);
};

function updateDockBadges() {
  const n = edPending();
  $('#dockEdBadge').hidden = !n;
  $('#dockEdBadge').textContent = String(n);
  const codeDirty = state.code.current !== state.code.saved;
  $('#dockCodeDot').hidden = !codeDirty;
  const expCount = state.project?.exports?.length || 0;
  $('#dockExpBadge').hidden = !expCount;
  $('#dockExpBadge').textContent = String(expCount);
  $('#dockLogDot').hidden = !state.logHasError;
}

/* ------------------------------------------------------------------ chat & quick chips */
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
  if (state.bubble) {
    state.bubble.el.innerHTML = marked.parse(state.bubble.text);
    decorateCodeBlocks(state.bubble.el);
  }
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
  if (m.scrollHeight - m.scrollTop - m.clientHeight < 220) m.scrollTop = m.scrollHeight;
}

function setBusy(busy) {
  state.busy = busy;
  $('#btnStop').hidden = !busy;
  $('#btnSend').hidden = busy;
  $('#btnExport').disabled = busy || !state.versions.length;
  $('#btnStartGen').disabled = busy;
  if (!busy) working(null);
  renderEditor();
  renderCodePanel();
  renderQuickChips();
  updateStepper();
}

function working(text, extra = '', pct = null) {
  $('#working').hidden = !text;
  if (text) {
    $('#workingText').textContent = extra ? `${text}: ${extra}` : `${text}…`;
    $('#workingPct').hidden = pct == null;
    if (pct != null) $('#workingPct').textContent = pct + '%';
  }
}

function initQuickChips() {
  const box = $('#quickChips');
  box.innerHTML = '';
  for (const label of QUICK_REFINES) {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = label;
    b.onclick = () => { $('#input').value = label; autoGrow($('#input')); $('#input').focus(); };
    box.appendChild(b);
  }
}
function renderQuickChips() {
  $('#quickChips').hidden = !state.project || !state.versions.length || state.busy;
}

function submit(text) {
  text = text.trim();
  if (!text || state.busy) return;
  if (!state.project) {
    state.pendingFirst = text;
    const firstLine = text.replace(/^\[.*?\]\s*/, '').split('\n').find(l => l.trim()) || 'Névtelen animáció';
    send({
      cmd: 'new', title: firstLine.slice(0, 60), aspect: state.newAspect, mode: state.newMode,
      options: state.newOpts, colors: state.newColors || undefined,
    });
    return;
  }
  userMsg(text);
  $('#messages').lastChild.scrollIntoView({ block: 'end' });
  setLive('Claude gondolkodik', { thinking: true });
  send({ cmd: 'send', text });
}

function autoGrow(ta) {
  ta.style.height = 'auto';
  ta.style.height = Math.min(ta.scrollHeight, window.innerHeight * 0.36) + 'px';
}

/* ------------------------------------------------------------------ script file import */
function triggerScriptImport(target) {
  state.scriptImportTarget = target;
  $('#scriptFileInput').value = '';
  $('#scriptFileInput').click();
}
$('#btnImportScriptStart').onclick = () => triggerScriptImport('starter');
$('#btnImportScriptChat').onclick = () => triggerScriptImport('chat');
$('#scriptFileInput').onchange = async e => {
  const file = e.target.files?.[0];
  if (!file) return;
  const text = (await file.text()).trim();
  if (!text) return toast('A kiválasztott fájl üres.');
  if (state.scriptImportTarget === 'starter' && !state.project) {
    $('#starterPrompt').value = text;
    $('#scriptMode').checked = true;
    $('#starterPrompt').focus();
    toast(`Forgatókönyv betöltve: ${file.name}`, 3000);
  } else {
    $('#input').value = text;
    autoGrow($('#input'));
    $('#input').focus();
    toast(`Szöveg betöltve a chatbe: ${file.name}`, 3000);
  }
};

$('#btnStartGen').onclick = () => {
  let text = $('#starterPrompt').value.trim();
  if (!text) { toast('Írj be egy témát vagy forgatókönyvet, vagy válassz a sablonok közül!'); $('#starterPrompt').focus(); return; }
  if ($('#scriptMode').checked) {
    text = `Készíts animációt az alábbi narrációs forgatókönyv alapján. Tagold a jeleneteket a szöveg bekezdései szerint self.next_section(...) hívásokkal, hogy az idővonalon könnyen szinkronizálható legyen a hangalámondással:\n\n${text}`;
  }
  $('#starterPrompt').value = '';
  submit(text);
};
$('#starterPrompt').onkeydown = e => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) { e.preventDefault(); $('#btnStartGen').click(); }
};

/* ------------------------------------------------------------------ stage & video player */
const ASPECT_CSS = { '16:9': '16 / 9', '9:16': '9 / 16', '1:1': '1 / 1', '4:3': '4 / 3' };
function setScreenAspect(aspect) { $('#screen').style.setProperty('--ar', ASPECT_CSS[aspect] || '16 / 9'); }

function showEmpty() {
  const fresh = !state.project;
  $('#app').classList.toggle('no-chat', fresh);
  $('#starter').hidden = !fresh;
  $('#workspace').hidden = fresh;
  $('#stageTools').hidden = fresh;
  $('#video').hidden = true; $('#video').removeAttribute('src');
  $('#empty').hidden = false;
  $('#transport').hidden = true;
  $('#sceneBadge').hidden = true;
  $('#lanes').hidden = true; $('#btnLanesToggle').hidden = true;
  setScreenAspect(state.project?.aspect || '16:9');
  if (fresh) { showMeta(); renderStarter(); }
  $('#versions').hidden = true; $('#pending').hidden = true;
  $('#tlEmptyHint').hidden = false;
  timeline.stopAudio();
  timeline.render();
  renderCodePanel();
  renderExportPanel();
  updateStepper();
  if (!$('#messages').children.length) {
    $('#messages').innerHTML = fresh
      ? '<p class="chat-hint">Középen írd be a témát vagy illeszd be a forgatókönyvet, állítsd be a képarányt és a színeket – aztán indulhat a generálás!</p>'
      : '<p class="chat-hint">Írd le lent, mit szeretnél látni. Minden kérés után elkészül egy gyors előnézet, amit aztán API-költség nélkül finomíthatsz.</p>';
  }
}

function addVersion(n, path) {
  if (!state.versions.includes(n)) state.versions.push(n);
  renderChips();
  showVersion(n, path);
}

function showVersion(n, path) {
  state.viewing = n;
  $('#app').classList.remove('no-chat');
  const v = $('#video');
  v.src = videoUrl(path || `${state.project.renders_dir || state.project.path + '/Előnézetek'}/v${String(n).padStart(3, '0')}.mp4`);
  v.loop = state.loop;
  v.playbackRate = PLAY_RATES[state.playRateIdx];
  v.hidden = false; $('#empty').hidden = true;
  $('#starter').hidden = true; $('#workspace').hidden = false;
  $('#transport').hidden = false;
  setScreenAspect(state.project?.aspect);
  const isVertical = state.project?.aspect === '9:16';
  $('#btnLanesToggle').hidden = !isVertical;
  $('#btnLanesToggle').classList.toggle('on', state.lanesOn);
  $('#lanes').hidden = !isVertical || !state.lanesOn;
  v.play().catch(() => {});
  $('#versions').hidden = false;
  renderChips();
  state.code.loaded = false;
  if (state.dock === 'code') send({ cmd: 'code', version: n });
  renderEditor();
  renderExportPanel();
  updateTransport();
  updateStepper();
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

/* ---------- custom studio transport bar ---------- */
function updateTransport() {
  const v = $('#video');
  if (v.hidden) return;
  const cur = v.currentTime || 0, dur = Number.isFinite(v.duration) ? v.duration : 0;
  const playing = !(v.paused || v.ended);
  // Runs every frame while playing: only rebuild the icon when the state changes, otherwise the
  // button's content is replaced between mousedown and mouseup and the click never fires.
  const pb = $('#btnPlay');
  if (pb.dataset.playing !== String(playing)) {
    pb.dataset.playing = String(playing);
    pb.innerHTML = icon(playing ? 'pause' : 'play');
    pb.setAttribute('aria-label', playing ? 'Megállítás' : 'Lejátszás');
  }
  $('#timeLabel').textContent = `${fmtTimecode(cur)} / ${fmtTimecode(dur)}`;
  const pct = dur > 0 ? Math.min(100, Math.max(0, 100 * cur / dur)) : 0;
  $('#scrubFill').style.width = pct + '%';
  $('#scrubThumb').style.left = pct + '%';

  // Scene ticks on scrub bar
  const ticks = $('#scrubTicks');
  const secs = timeline.getRendered();
  if (dur > 0 && secs.length > 1) {
    const key = secs.map(s => s.start).join(',');
    if (ticks.dataset.k !== key) {
      ticks.dataset.k = key;
      ticks.innerHTML = secs.slice(1).map(s => `<i style="left:${Math.min(100, (s.start / dur) * 100)}%"></i>`).join('');
    }
  } else if (ticks.dataset.k) {
    ticks.dataset.k = ''; ticks.innerHTML = '';
  }

  // Active scene corner badge
  const sc = timeline.currentScene(cur);
  const badge = $('#sceneBadge');
  if (sc && secs.length > 1) {
    badge.hidden = false;
    badge.textContent = sc.name;
  } else {
    badge.hidden = true;
  }
}

$('#video').onclick = () => timeline.togglePlay();
$('#btnPlay').onclick = () => timeline.togglePlay();
$('#btnPrevScene').onclick = () => timeline.prevScene();
$('#btnNextScene').onclick = () => timeline.nextScene();
$('#btnStepBack').onclick = () => stepVideo(-0.1);
$('#btnStepFwd').onclick = () => stepVideo(0.1);

function stepVideo(delta) {
  const v = $('#video');
  if (v.hidden || !Number.isFinite(v.duration)) return;
  v.pause();
  v.currentTime = Math.max(0, Math.min(v.duration, (v.currentTime || 0) + delta));
}

// Interactive scrub bar drag
$('#scrubWrap').onpointerdown = e => {
  const v = $('#video');
  if (v.hidden || !Number.isFinite(v.duration) || !v.duration) return;
  const wrap = $('#scrubWrap');
  wrap.setPointerCapture(e.pointerId);
  const seekEv = ev => {
    const r = wrap.getBoundingClientRect();
    const frac = Math.min(1, Math.max(0, (ev.clientX - r.left) / r.width));
    v.currentTime = frac * v.duration;
  };
  seekEv(e);
  const mv = ev => seekEv(ev);
  const up = () => { wrap.removeEventListener('pointermove', mv); wrap.removeEventListener('pointerup', up); };
  wrap.addEventListener('pointermove', mv);
  wrap.addEventListener('pointerup', up);
};

$('#btnLoop').onclick = () => toggleLoop();
function toggleLoop() {
  state.loop = !state.loop;
  $('#video').loop = state.loop;
  $('#btnLoop').classList.toggle('on', state.loop);
}

$('#btnPlayRate').onclick = () => {
  state.playRateIdx = (state.playRateIdx + 1) % PLAY_RATES.length;
  const r = PLAY_RATES[state.playRateIdx];
  $('#video').playbackRate = r;
  $('#btnPlayRate').textContent = String(r).replace('.', ',') + '×';
  $('#btnPlayRate').classList.toggle('on', r !== 1);
};

$('#btnLanesToggle').onclick = () => {
  state.lanesOn = !state.lanesOn;
  $('#lanes').hidden = !state.lanesOn;
  $('#btnLanesToggle').classList.toggle('on', state.lanesOn);
};

// Fullscreen preview: the preview area covers the whole window (video scaled to fit, transport bar
// kept at the bottom) and the app window itself goes fullscreen, so the video fills the monitor.
async function setFullscreen(on) {
  on = !!on;
  if (state.theater === on) return;
  state.theater = on;
  document.body.classList.toggle('preview-fs', on);
  $('#btnTheater').innerHTML = icon(on ? 'minimize' : 'maximize');
  $('#btnTheater').classList.toggle('on', on);
  $('#btnTheater').title = on ? 'Kilépés a teljes képernyőből (Esc / F)' : 'Teljes képernyő (F) – kilépés: Esc';
  try {
    const { getCurrentWindow } = await import('@tauri-apps/api/window');
    await getCurrentWindow().setFullscreen(on);
  } catch { /* the preview still fills the window */ }
}
$('#btnTheater').onclick = () => setFullscreen(!state.theater);
$('#video').addEventListener('dblclick', () => setFullscreen(!state.theater));

// Save current video frame (+ overlays) as crisp PNG
$('#btnSnapshot').onclick = async () => {
  const v = $('#video');
  if (v.hidden || !v.videoWidth) return toast('Nincs megjeleníthető képkocka.');
  const cv = document.createElement('canvas');
  cv.width = v.videoWidth; cv.height = v.videoHeight;
  const ctx = cv.getContext('2d');
  ctx.drawImage(v, 0, 0, cv.width, cv.height);
  if (!timeline.overlayLayer.hidden && timeline.overlayLayer.width > 0) {
    ctx.drawImage(timeline.overlayLayer, 0, 0, cv.width, cv.height);
  }
  const blob = await new Promise(res => cv.toBlob(res, 'image/png'));
  if (!blob) return toast('Nem sikerült képkockát menteni.');
  const bytes = Array.from(new Uint8Array(await blob.arrayBuffer()));
  const { save } = await import('@tauri-apps/plugin-dialog');
  const base = (state.project?.title || 'kepkocka').replace(/[\\/:*?"<>|]+/g, '').slice(0, 50);
  const dst = await save({ defaultPath: `${base}-v${state.viewing || 1}.png`, filters: [{ name: 'PNG kép', extensions: ['png'] }] });
  if (dst) {
    await invoke('write_binary_file', { dst, data: bytes });
    toast('Képkocka elmentve: ' + dst);
  }
};

/* ------------------------------------------------------------------ start screen */
function initTemplates() {
  const cats = ['Mind', ...new Set(TEMPLATES.map(t => t.cat))];
  const catBox = $('#ideaCats');
  catBox.innerHTML = '';
  for (const c of cats) {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = c; b.dataset.cat = c;
    b.classList.toggle('on', c === state.ideaCat);
    b.onclick = () => { state.ideaCat = c; renderTemplates(); };
    catBox.appendChild(b);
  }
  renderTemplates();
}
function renderTemplates() {
  $$('#ideaCats button').forEach(b => b.classList.toggle('on', b.dataset.cat === state.ideaCat));
  const list = state.ideaCat === 'Mind' ? TEMPLATES : TEMPLATES.filter(t => t.cat === state.ideaCat);
  const box = $('#examples');
  box.innerHTML = '';
  for (const item of list) {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = item.text;
    b.onclick = () => {
      $('#starterPrompt').value = item.text;
      $('#starterPrompt').focus();
    };
    box.appendChild(b);
  }
}

function themeColors(key) {
  const t = THEMES[key];
  if (t?.background) return t;
  const st = state.style || {};
  return {
    background: st.background || '#000000',
    text_color: st.text_color || '#FFFFFF',
    palette: (st.palette && st.palette.length >= 3) ? st.palette : THEMES.dark.palette,
  };
}
function paintMock(c) {
  const m = $('#mock');
  m.style.setProperty('--bg', c.background); m.style.setProperty('--fg', c.text_color);
  c.palette.slice(0, 3).forEach((p, i) => m.style.setProperty('--p' + i, p));
}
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
    tag.title = 'Egyedileg beállított színek. Egy séma választása visszaállítja őket.';
    box.appendChild(tag);
  }
}
function setOpt(key, value) {
  if (value) state.newOpts[key] = value; else delete state.newOpts[key];
  localStorage.setItem(LS_OPTS, JSON.stringify(state.newOpts));
  renderStarter();
}
function renderStarter() {
  $$('#aspects button').forEach(b => b.classList.toggle('on', b.dataset.aspect === state.newAspect));
  const explain = state.newMode === 'explain';
  $('#modeExplain').checked = explain;
  $('#modeHint').textContent = explain
    ? 'Cím, lépésenkénti feliratok és összegzés.'
    : 'Csak animáció és matek jelölések – ha külön narrálod.';
  $$('.starter .seg').forEach(seg => seg.querySelectorAll('button').forEach(b => {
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
  }, liveC => paintMock(liveC));

  const m = $('#mock');
  m.style.setProperty('--ar', ASPECT_CSS[state.newAspect] || '16 / 9');
  paintMock(c);
  const tall = state.newAspect === '9:16';
  m.classList.toggle('tall', tall);
  $('#mockTitle').hidden = !explain; $('#mockCaption').hidden = !explain;
  $('#mockLanes').hidden = !tall;
  $('#mockCap').textContent = `Előnézet: ${state.newAspect}, ${own ? 'saját' : THEMES[theme].name.toLowerCase()} színek` +
    (tall ? '. A csíkozott biztonsági sávok szabadon maradnak.' : '.');
}

$$('.starter .seg').forEach(seg => {
  seg.onclick = e => { const b = e.target.closest('button'); if (b) setOpt(seg.dataset.opt, b.dataset.value); };
});
$('#aspects').onclick = e => {
  const b = e.target.closest('[data-aspect]');
  if (!b) return;
  state.newAspect = b.dataset.aspect;
  localStorage.setItem(LS_ASPECT, state.newAspect);
  showMeta(); renderStarter();
};
$('#modeExplain').onchange = () => {
  state.newMode = $('#modeExplain').checked ? 'explain' : 'clean';
  localStorage.setItem(LS_MODE, state.newMode);
  renderStarter();
};

/* ------------------------------------------------------------------ manual editor (0 $ API cost) */
const ED_TABS = [
  ['text', 'Szövegek', 'type', it => it.kind === 'text' || it.kind === 'formula'],
  ['color', 'Színek', 'palette', it => it.kind === 'color'],
  ['number', 'Méretek', 'ruler', it => it.kind === 'number'],
  ['duration', 'Időzítés', 'clock', it => it.kind === 'duration'],
  ['project', 'Projekt', 'settings', null],
];
const ED_EMPTY = {
  text: 'Ebben a jelenetben nincs közvetlenül szerkeszthető szöveg vagy képlet.',
  color: 'A kódban nincs külön megadott szín: minden a fenti színpalettát használja.',
  number: 'Nincs közvetlenül állítható méret ebben a jelenetben.',
  duration: 'Nincs külön állítható időzítés. Az egész videó tempója a Projekt fülön állítható.',
};

function initLatexBar() {
  const box = $('#latexBtns');
  box.innerHTML = '';
  for (const [label, snippet, title] of LATEX_SNIPPETS) {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = label; b.title = `${title} (${snippet})`;
    b.onmousedown = e => {
      e.preventDefault();   // keep focus on the active formula input
      const inp = state.ed.activeFormulaInput;
      if (!inp) return;
      const start = inp.selectionStart ?? inp.value.length;
      const end = inp.selectionEnd ?? inp.value.length;
      inp.value = inp.value.slice(0, start) + snippet + inp.value.slice(end);
      const brace = snippet.indexOf('{}');
      const pos = brace >= 0 ? start + brace + 1 : start + snippet.length;
      inp.setSelectionRange(pos, pos);
      inp.dispatchEvent(new Event('input', { bubbles: true }));
    };
    box.appendChild(b);
  }
}

function edReset(keepHistory = false) {
  state.ed.changes.clear(); state.ed.theme = null; state.ed.speed = null; state.ed.colors = null; state.ed.plan = null;
  if (!keepHistory) edHistClear();
  updateDockBadges();
}
function edPending() {
  return state.ed.changes.size + (state.ed.theme != null || state.ed.colors != null) + (state.ed.speed != null) + (state.ed.plan != null);
}
function edEditable() {
  const d = state.ed.data;
  return !!d && !d.error && !state.busy && d.version != null && d.version === state.viewing;
}

function sceneIndexOf(t) {
  const secs = state.ed.data?.sections || [];
  if (t == null || !secs.length) return null;
  const s = secs.find(x => t >= x.start - 1e-6 && t <= x.start + x.duration + (x.pause || 0) + 1e-6);
  return s ? s.index : null;
}
function sceneOf(t) {
  const secs = state.ed.data?.sections || [];
  if (t == null || secs.length < 2) return '';
  const s = secs.find(x => t >= x.start - 1e-6 && t <= x.start + x.duration + (x.pause || 0) + 1e-6);
  return s ? `„${s.name}”` : '';
}

function renderEditor() {
  timeline.render();
  if (!state.project || !state.versions.length) {
    $('#pending').hidden = true;
    $('#edBody').innerHTML = '<p class="dock-empty">Az első előnézet elkészülte után itt módosíthatod a szövegeket, képleteket, színeket és méreteket – API-költség nélkül.</p>';
    $('#edNote').hidden = true; $('#edSceneFilter').hidden = true; $('#latexBar').hidden = true;
    updateDockBadges();
    return;
  }
  edTouched.inRender = true;
  const d = state.ed.data;
  let note = '';
  if (!d) note = 'Betöltés…';
  else if (d.error) note = d.error;
  else if (d.version == null) note = 'A jelenlegi kódhoz nincs kész előnézet. Kérj javítást a chatben, vagy térj vissza egy változathoz.';
  else if (state.viewing !== d.version) note = `Most a v${state.viewing} változatot nézed, a szerkesztő a v${d.version} változatot módosítja. Válts a v${d.version} változatra, vagy kattints a „Visszatérés ehhez” gombra.`;
  else if (state.busy) note = 'Amíg Claude vagy a renderelő dolgozik, a szerkesztés szünetel.';
  $('#edNote').hidden = !note; $('#edNote').textContent = note;

  const isProjTab = state.ed.tab === 'project';
  $('#edSearchWrap').hidden = isProjTab;
  $('#edChangedOnly').hidden = isProjTab;

  // Scene filter bar (when there are 2+ scenes)
  const secs = d?.sections || [];
  const sf = $('#edSceneFilter');
  if (!isProjTab && secs.length > 1) {
    sf.hidden = false;
    sf.innerHTML = '';
    const allB = document.createElement('button');
    allB.type = 'button'; allB.textContent = 'Összes jelenet';
    allB.classList.toggle('on', state.ed.sceneFilter == null);
    allB.onclick = () => { state.ed.sceneFilter = null; renderEditor(); };
    sf.appendChild(allB);
    for (const s of secs) {
      const b = document.createElement('button');
      b.type = 'button'; b.textContent = s.name;
      b.classList.toggle('on', state.ed.sceneFilter === s.index);
      b.onclick = () => { state.ed.sceneFilter = state.ed.sceneFilter === s.index ? null : s.index; renderEditor(); };
      sf.appendChild(b);
    }
  } else {
    sf.hidden = true;
  }

  const body = $('#edBody');
  body.innerHTML = '';
  body.classList.toggle('locked', !edEditable());
  state.ed.activeFormulaInput = null;
  $('#latexBar').hidden = true;

  if (isProjTab) {
    renderProjectTab(body);
  } else {
    const tabDef = ED_TABS.find(t => t[0] === state.ed.tab);
    let list = (d?.items || []).filter(tabDef[3]);
    if (state.ed.tab === 'color' && d && !d.error) body.appendChild(paletteBlock());
    if (state.ed.tab === 'color' && list.length) body.appendChild(usedColors(list));

    // Apply search / scene / changed filters
    const q = state.ed.search.trim().toLowerCase();
    const groups = [];
    for (let i = 0; i < list.length;) {
      let j = i + 1;
      if (list[i].group) while (j < list.length && list[j].group === list[i].group) j++;
      groups.push(list.slice(i, j));
      i = j;
    }
    const filtered = groups.filter(g => {
      if (state.ed.changedOnly && !g.some(x => state.ed.changes.has(x.id))) return false;
      if (state.ed.sceneFilter != null && sceneIndexOf(g[0].t) !== state.ed.sceneFilter) return false;
      if (q) {
        const hay = g.map(x => `${x.object || ''} ${x.label || ''} ${x.context || ''} ${x.value ?? ''}`).join(' ').toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    if (d && !list.length) body.insertAdjacentHTML('beforeend', `<p class="hint">${esc(ED_EMPTY[state.ed.tab])}</p>`);
    else if (d && !filtered.length) body.insertAdjacentHTML('beforeend', '<p class="hint">A szűrésnek megfelelő elem nem található.</p>');

    // Group items visually by scene when multiple scenes exist (using render sections or AST next_section)
    const showGroupHeaders = state.ed.sceneFilter == null && filtered.length > 0 &&
      (secs.length > 1 || new Set(filtered.map(g => g[0].section).filter(Boolean)).size > 1);
    let lastSecKey = null;
    for (const g of filtered) {
      if (showGroupHeaders) {
        const it0 = g[0];
        const secObj = it0.t != null ? secs.find(x => it0.t >= x.start - 1e-6 && it0.t <= x.start + x.duration + (x.pause || 0) + 1e-6) : null;
        const secTitle = secObj ? secObj.name : (it0.section || 'Általános / beállítások');
        if (secTitle !== lastSecKey) {
          lastSecKey = secTitle;
          const sh = document.createElement('div');
          sh.className = 'ed-sec-head';
          sh.innerHTML = `${icon('film', 'ico-xs')}<span>${esc(secTitle)}</span>`;
          if (secObj) {
            const jb = document.createElement('button');
            jb.type = 'button'; jb.className = 'ghost small ed-sec-time';
            jb.innerHTML = `${icon('playOutline', 'ico-xs')}<span>${fmtSec(secObj.start)}</span>`;
            jb.title = 'Ugrás a jelenet elejére';
            jb.onclick = () => seek(secObj.start + 0.02);
            sh.appendChild(jb);
          }
          body.appendChild(sh);
        }
      }
      body.appendChild(edRow(g, showGroupHeaders));
    }
  }
  edTouched();
  edTouched.inRender = false;
}

$('#edSearch').oninput = e => { state.ed.search = e.target.value; renderEditor(); };
$('#edChangedOnly').onclick = () => {
  state.ed.changedOnly = !state.ed.changedOnly;
  $('#edChangedOnly').classList.toggle('on', state.ed.changedOnly);
  renderEditor();
};

function edTouched() {
  const items = state.ed.data?.items || [];
  const tabs = $('#edTabs');
  tabs.innerHTML = '';
  for (const [key, label, ico, f] of ED_TABS) {
    const mine = f ? items.filter(f) : [];
    const changed = f ? mine.some(it => state.ed.changes.has(it.id)) || (key === 'color' && (state.ed.theme != null || state.ed.colors != null))
      : state.ed.speed != null;
    const b = document.createElement('button');
    b.type = 'button'; b.setAttribute('role', 'tab'); b.setAttribute('aria-selected', String(state.ed.tab === key));
    b.className = 'tab' + (state.ed.tab === key ? ' on' : '');
    const rows = new Set(mine.map(it => it.group || it.id)).size;
    b.innerHTML = `${icon(ico, 'ico-xs')}<span>${esc(label)}</span>` + (f ? ` <small>${rows}</small>` : '') + (changed ? ' <i class="dot"></i>' : '');
    b.onclick = () => { state.ed.tab = key; renderEditor(); };
    tabs.appendChild(b);
  }
  if (!edTouched.inRender) timeline.render();
  const n = edPending();
  $('#pending').hidden = !n;
  $('#edCount').textContent = `${n} módosítás vár`;
  $('#edApply').disabled = !edEditable();
  updateDockBadges();
}

function edRow(group, groupedByScene = false) {
  const it = group[0];
  const isChanged = group.some(g => state.ed.changes.has(g.id));
  const row = document.createElement('div');
  row.className = 'ed-row' + (isChanged ? ' changed' : '');
  const lab = document.createElement('div');
  lab.className = 'ed-label';
  const obj = it.object || '';
  let title, prop;
  if (it.kind === 'duration') {
    title = obj || (it.action === 'wait' ? 'Szünet' : 'Animációs lépés');
    prop = it.action === 'wait' ? 'Kivárás' : 'Animáció hossza';
  } else if (it.kind === 'text' || it.kind === 'formula') {
    title = obj || it.label.replace(/ \(.*\)$/, '');
    prop = it.kind === 'formula' ? 'Képlet' : 'Szöveg';
  } else {
    title = obj || it.context || it.label;
    prop = it.label ? it.label[0].toUpperCase() + it.label.slice(1) : '';
  }
  const scene = groupedByScene ? '' : (sceneOf(it.t) || (it.section ? `„${it.section}”` : ''));
  const extraParts = [scene, `${it.line}. sor`].filter(Boolean).join(' · ');
  lab.innerHTML =
    `<b>${esc(title)}</b>` +
    `<span class="ed-label-meta">` +
      (prop ? `<span class="ed-prop">${esc(prop)}</span>` : '') +
      (extraParts ? `<small>${esc(extraParts)}</small>` : '') +
    `</span>`;
  lab.title = `${title}\nTulajdonság: ${prop}\n${it.line}. sor a kódban${it.context ? ': ' + it.context : ''}`;

  const inputs = document.createElement('div');
  inputs.className = 'ed-input' + (group.length > 1 ? ' parts' : '');
  for (const g of group) inputs.appendChild(edInput(g, row, group));

  const actions = document.createElement('div');
  actions.className = 'ed-row-actions';
  if (isChanged) {
    const rst = document.createElement('button');
    rst.type = 'button'; rst.className = 'ghost icon-btn';
    rst.innerHTML = icon('reset', 'ico-xs');
    rst.title = 'Eredeti érték visszaállítása';
    rst.onclick = () => {
      edRecord();
      for (const g of group) state.ed.changes.delete(g.id);
      renderEditor();
    };
    actions.appendChild(rst);
  }
  if (it.t != null) {
    const b = document.createElement('button');
    b.type = 'button'; b.className = 'ghost small seek';
    b.innerHTML = `${icon('playOutline', 'ico-xs')}<span>${fmtSec(it.t)}</span>`;
    b.title = 'Ugrás ehhez a ponthoz a videóban';
    b.onclick = () => seek(it.t);
    actions.appendChild(b);
  }
  row.append(lab, inputs, actions);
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
    if (it.kind === 'formula') {
      el.classList.add('tex');
      el.title = 'LaTeX-képlet – használd a fenti gyorsgombokat is';
      el.addEventListener('focus', () => { state.ed.activeFormulaInput = el; $('#latexBar').hidden = false; });
    } else {
      el.addEventListener('focus', () => { state.ed.activeFormulaInput = null; $('#latexBar').hidden = true; });
    }
    el.oninput = () => edSet(it, el.value, row, group);
  } else if (it.kind === 'color') {
    el = document.createElement('span'); el.className = 'color';
    const c = focusEl = document.createElement('input');
    c.type = 'color'; c.value = String(cur).toLowerCase();
    const hex = document.createElement('code'); hex.textContent = String(cur).toUpperCase();
    c.oninput = () => { hex.textContent = c.value.toUpperCase(); edSet(it, c.value.toUpperCase(), row, group); };
    el.append(c, hex);
    // Quick project palette swatches for 1-click color matching
    const sc = state.ed.data?.style_colors;
    const swList = sc ? [sc.text_color, ...(sc.palette || [])].filter(Boolean) : [];
    for (const sw of swList) {
      const sb = document.createElement('button');
      sb.type = 'button'; sb.className = 'quick-sw';
      sb.style.background = sw; sb.title = `Palettaszín: ${sw}`;
      sb.onclick = () => { c.value = sw.toLowerCase(); hex.textContent = sw.toUpperCase(); edSet(it, sw.toUpperCase(), row, group); };
      el.append(sb);
    }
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
  focusEl.addEventListener('focus', () => { if (it.t != null) seek(it.t); });
  return el;
}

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

function paletteBlock() {
  const box = document.createElement('div');
  box.className = 'ed-palette' + (state.ed.theme != null || state.ed.colors != null ? ' changed' : '');
  box.innerHTML = '<div class="ed-label"><b>Színpaletta</b><small>Háttér, szöveg és a fő színek. A régi palettaszínek automatikusan követik.</small></div>';
  const right = document.createElement('div');
  right.className = 'ed-pal-body';
  const themesBox = document.createElement('div'); themesBox.className = 'themes compact';
  const colorsBox = document.createElement('div'); colorsBox.className = 'palette';
  right.append(themesBox, colorsBox);
  box.append(right);
  const d = { ...state.ed.data };
  if (!d.style_colors?.palette) d.style_colors = themeColors(d.theme || 'settings');
  const resetToTheme = state.ed.colors && !state.ed.colors.palette;
  const own = state.ed.colors?.palette ? state.ed.colors : (!resetToTheme && state.ed.theme == null && d.colors ? d.style_colors : null);
  const theme = state.ed.theme ?? d.theme ?? 'settings';
  const shown = own || (state.ed.theme != null || resetToTheme ? themeColors(theme) : d.style_colors);
  buildThemes(themesBox, own ? null : theme, key => {
    edRecord();
    state.ed.theme = key === d.theme ? null : key;
    state.ed.colors = d.colors ? {} : null;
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
  const mode = document.createElement('label');
  mode.className = 'mode';
  mode.innerHTML = '<input type="checkbox" /><span class="switch"></span><span>Cím, feliratok, összegzés</span>';
  const cb = mode.querySelector('input');
  cb.checked = (state.project?.mode || 'explain') === 'explain';
  cb.disabled = state.busy;
  cb.onchange = () => setProjectMode(cb.checked ? 'explain' : 'clean');
  row('Magyarázó szöveg', 'Claude a következő chat-kérésnél alakítja át (API-hívás).', mode, true);

  const speed = state.ed.speed ?? d.speed ?? 1;
  const seg = document.createElement('div'); seg.className = 'seg';
  for (const v of SPEEDS) {
    const b = document.createElement('button');
    b.type = 'button'; b.textContent = String(v).replace('.', ',') + '×';
    b.className = Math.abs(v - speed) < 1e-6 ? 'on' : '';
    b.onclick = () => { edRecord(); state.ed.speed = Math.abs(v - (d.speed ?? 1)) < 1e-6 ? null : v; renderEditor(); };
    seg.append(b);
  }
  row('Teljes videó sebessége', 'Az egész videóra (helyi renderelés, 0 $). Jelenetenként az Idővonal fülön állíthatod.', seg).classList.toggle('changed', state.ed.speed != null);
}

function setProjectMode(mode) {
  if (!state.project || mode === state.project.mode) return;
  state.project.mode = mode;
  send({ cmd: 'set_mode', mode });
  activity(mode === 'explain'
    ? 'Magyarázó mód: a következő chat-kéréstől cím, feliratok és összegzés is lesz.'
    : 'Csak animáció mód: a következő chat-kéréstől nem lesz magyarázó szöveg.');
}

/* ------------------------------------------------------------------ direct local code editor */
function onCodeLoaded(ev) {
  state.code.saved = ev.code || '';
  state.code.current = state.code.saved;
  state.code.version = ev.version;
  state.code.loaded = true;
  state.code.error = '';
  renderCodePanel();
}

function syncCodeLines() {
  const txt = $('#codeInput').value;
  const n = Math.max(1, txt.split('\n').length);
  let out = '';
  for (let i = 1; i <= n; i++) out += i + (i < n ? '\n' : '');
  $('#codeLines').textContent = out;
}

function renderCodePanel() {
  const inp = $('#codeInput');
  const isLatest = state.versions.length > 0 && state.viewing === state.versions.at(-1);
  const canEdit = !!state.project && !state.busy && (isLatest || !state.versions.length);
  if (inp.value !== state.code.current) inp.value = state.code.current;
  inp.readOnly = !canEdit;
  syncCodeLines();

  const dirty = state.code.current !== state.code.saved;
  $('#codeInfo').textContent = !state.project ? 'Nincs megnyitott projekt'
    : !isLatest && state.versions.length ? `v${state.viewing} kódja (csak olvasható – válts a legújabb változatra a szerkesztéshez)`
    : dirty ? 'scene.py · nem mentett helyi módosítás (API-költség nélkül renderelhető)'
    : 'scene.py · szerkeszd közvetlenül és rendereld helyben, API-költség nélkül';
  $('#btnCodeReset').disabled = !dirty || !canEdit;
  $('#btnCodeRender').disabled = !dirty || !canEdit;
  $('#codeError').hidden = !state.code.error;
  $('#codeError').textContent = state.code.error;
  updateDockBadges();
}

$('#codeInput').oninput = () => {
  state.code.current = $('#codeInput').value;
  state.code.error = '';
  renderCodePanel();
};
$('#codeInput').onscroll = () => { $('#codeLines').scrollTop = $('#codeInput').scrollTop; };
$('#codeInput').onkeydown = e => {
  if (e.key === 'Tab' && !$('#codeInput').readOnly) {
    e.preventDefault();
    const ta = $('#codeInput'), s = ta.selectionStart, end = ta.selectionEnd;
    ta.value = ta.value.slice(0, s) + '    ' + ta.value.slice(end);
    ta.selectionStart = ta.selectionEnd = s + 4;
    ta.dispatchEvent(new Event('input'));
  } else if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && !$('#btnCodeRender').disabled) {
    e.preventDefault();
    $('#btnCodeRender').click();
  }
};
$('#btnCodeCopy').onclick = () => {
  if (!state.code.current) return;
  navigator.clipboard?.writeText(state.code.current).then(() => toast('Kód vágólapra másolva.', 2000));
};
$('#btnCodeReset').onclick = () => {
  state.code.current = state.code.saved;
  state.code.error = '';
  renderCodePanel();
};
$('#btnCodeRender').onclick = () => {
  if (state.busy || state.code.current === state.code.saved) return;
  state.code.error = '';
  renderCodePanel();
  send({ cmd: 'save_code', code: state.code.current });
  activity('Kézi kódszerkesztés: helyi renderelés API-hívás nélkül.');
};

/* ------------------------------------------------------------------ export studio */
function selectQuality(q) {
  state.quality = q;
  localStorage.setItem(LS_QUALITY, q);
  $$('#qualityCards .q-card').forEach(b => {
    const on = b.dataset.q === q;
    b.classList.toggle('on', on);
    b.setAttribute('aria-checked', String(on));
  });
}
$('#qualityCards').onclick = e => {
  const b = e.target.closest('.q-card');
  if (b) selectQuality(b.dataset.q);
};

function renderExportPanel() {
  const aspect = state.project?.aspect || '16:9';
  $$('#qualityCards .q-card').forEach(b => {
    b.querySelector('.q-res').textContent = resolutionFor(aspect, b.dataset.q);
  });
  const counts = timeline.getCounts();
  const dur = $('#video').duration;
  const parts = [
    `<span>${icon('film', 'ico-xs')}Képarány: <b>${esc(aspect)}</b></span>`,
    `<span>${icon('clock', 'ico-xs')}Hossz: <b>${Number.isFinite(dur) ? fmtSec(dur) : '–'}</b></span>`,
    `<span>${icon('layers', 'ico-xs')}Jelenetek: <b>${counts.scenes || '–'}</b></span>`,
    `<span>${icon('music', 'ico-xs')}Hangsávok: <b>${counts.clips}</b></span>`,
    `<span>${icon('video', 'ico-xs')}Fedővideók: <b>${counts.overlays}</b></span>`,
  ];
  $('#exportSummary').innerHTML = parts.join('');
  $('#btnExport').disabled = state.busy || !state.versions.length;

  const list = state.project?.exports || [];
  $('#exportHistory').hidden = !list.length;
  const ul = $('#exportList');
  ul.innerHTML = '';
  for (const item of list) {
    const li = document.createElement('li');
    const dt = item.mtime ? new Date(item.mtime * 1000).toLocaleString('hu-HU', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';
    li.innerHTML = `<span class="exp-name" title="${esc(item.path)}">${esc(item.name)}</span>` +
      `<span class="exp-meta">${fmtBytes(item.size)} · ${esc(dt)}</span>`;
    const saveBtn = document.createElement('button');
    saveBtn.type = 'button'; saveBtn.className = 'ghost small';
    saveBtn.innerHTML = `${icon('download', 'ico-xs')}<span>Mentés…</span>`;
    saveBtn.onclick = () => saveVideoAs(item.path);
    const revBtn = document.createElement('button');
    revBtn.type = 'button'; revBtn.className = 'ghost icon-btn';
    revBtn.title = 'Megjelenítés mappában'; revBtn.innerHTML = icon('folder', 'ico-xs');
    revBtn.onclick = async () => { const { revealItemInDir } = await import('@tauri-apps/plugin-opener'); revealItemInDir(item.path); };
    li.append(saveBtn, revBtn);
    ul.appendChild(li);
  }
  updateDockBadges();
}

async function saveVideoAs(srcPath) {
  if (!srcPath) return;
  const { save } = await import('@tauri-apps/plugin-dialog');
  const name = (state.project?.title || 'animacio').replace(/[\\/:*?"<>|]+/g, '').slice(0, 60) + '.mp4';
  const dst = await save({ defaultPath: name, filters: [{ name: 'MP4 videó', extensions: ['mp4'] }] });
  if (dst) { await invoke('copy_file', { src: srcPath, dst }); toast('Elmentve: ' + dst); }
}

$('#btnExport').onclick = () => {
  if (!state.versions.length || state.busy) return;
  $('#exportResult').hidden = true;
  send({ cmd: 'export', quality: state.quality });
};
$('#btnSaveAs').onclick = () => saveVideoAs(state.exportPath);
$('#btnReveal').onclick = async () => {
  if (!state.exportPath) return;
  const { revealItemInDir } = await import('@tauri-apps/plugin-opener');
  revealItemInDir(state.exportPath);
};
// Shareable project file (.manimai): everything needed to keep editing it on another machine
const fileSafe = (t, n = 60) => (t || 'animacio').replace(/[\\/:*?"<>|]+/g, '').trim().slice(0, n) || 'animacio';
$('#btnSaveProject').onclick = async () => {
  if (!state.project?.path) return;
  if (state.busy) return toast('Várd meg, amíg az aktuális folyamat befejeződik.');
  const { save } = await import('@tauri-apps/plugin-dialog');
  const dest = await save({
    title: 'Projekt mentése fájlba',
    defaultPath: fileSafe(state.project.title) + '.manimai',
    filters: [{ name: 'Manim AI projekt', extensions: ['manimai'] }],
  });
  if (!dest) return;
  toast('Projekt csomagolása…', 2500);
  send({ cmd: 'export_project', project: state.project.path, dest: String(dest) });
};
$('#btnImportProject').onclick = async () => {
  if (state.busy) return toast('Várd meg, amíg az aktuális folyamat befejeződik.');
  const { open } = await import('@tauri-apps/plugin-dialog');
  const file = await open({
    multiple: false, title: 'Projekt megnyitása fájlból',
    filters: [{ name: 'Manim AI projekt', extensions: ['manimai'] }],
  });
  if (!file) return;
  toast('Projekt betöltése…', 2500);
  send({ cmd: 'import_project', path: String(file) });
};
$('#btnProjFolder').onclick = async () => {
  if (!state.project?.path) return;
  const { revealItemInDir } = await import('@tauri-apps/plugin-opener');
  revealItemInDir(state.project.path);
};

/* ------------------------------------------------------------------ log panel */
$('#btnLogCopy').onclick = () => {
  const txt = $('#renderLog').textContent;
  if (txt) navigator.clipboard?.writeText(txt).then(() => toast('Napló vágólapra másolva.', 2000));
};
$('#btnLogClear').onclick = () => { $('#renderLog').textContent = ''; state.logHasError = false; updateDockBadges(); };

/* ------------------------------------------------------------------ undo / redo */
const hist = { past: [], future: [], key: null, t: 0 };
const edMedia = () => ({ clips: state.ed.data?.plan?.clips || [], overlays: state.ed.data?.plan?.overlays || [] });
function edSnap() {
  const ed = state.ed;
  return JSON.stringify({ changes: [...ed.changes], theme: ed.theme, speed: ed.speed, colors: ed.colors, plan: ed.plan, ...edMedia() });
}
function edRecord(key) {
  const now = Date.now();
  if (key && key === hist.key && now - hist.t < 1500) { hist.t = now; return; }
  const s = edSnap();
  if (hist.past.at(-1) !== s) hist.past.push(s);
  if (hist.past.length > 200) hist.past.shift();
  hist.future = [];
  hist.key = key; hist.t = now;
  edHistButtons();
}
function edHistClear() { hist.past = []; hist.future = []; hist.key = null; edHistButtons(); }
function sendMedia(clips, overlays) {
  const d = state.ed.data;
  if (d?.plan) d.plan = { ...d.plan, clips, overlays };
  send({ cmd: 'set_clips', clips, overlays });
  timeline.render();
  renderExportPanel();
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
$('#edDiscard').onclick = () => { edRecord(); edReset(true); renderEditor(); };
$('#edApply').onclick = applyPendingTweaks;

function applyPendingTweaks() {
  const d = state.ed.data;
  if (!edEditable() || !edPending()) return;
  send({
    cmd: 'apply_tweaks', hash: d.hash,
    changes: [...state.ed.changes].map(([id, value]) => ({ id, value })),
    theme: state.ed.theme ?? undefined, speed: state.ed.speed ?? undefined,
    colors: state.ed.colors ?? undefined, plan: state.ed.plan ?? undefined,
  });
  activity(`Kézi módosítás: ${edPending()} változtatás – helyi renderelés, API-hívás nélkül.`);
}

/* ------------------------------------------------------------------ timeline wiring */
function seek(t) {
  const v = $('#video');
  if (v.hidden || !Number.isFinite(t)) return;
  v.pause();
  v.currentTime = Math.max(0, t - 0.04);
}

const timeline = createTimeline($('#timeline'), {
  video: $('#video'), screen: $('#screen'), esc, toast,
  getData: () => {
    if (!state.project || !state.versions.length || $('#video').hidden) return null;
    if (state.ed.data && !state.ed.data.error) return state.ed.data;
    return {
      sections: [], items: [], speed: state.project.speed || 1,
      plan: state.project.plan || { speeds: {}, pauses: {}, clips: [], overlays: [] },
      clips: {},
    };
  },
  onVisibility: visible => { $('#tlEmptyHint').hidden = visible; },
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
    const file = await open({
      multiple: false, title: 'Hangalámondás kiválasztása',
      filters: [{ name: 'Hangfájl', extensions: ['mp3', 'wav', 'm4a', 'aac', 'ogg', 'opus', 'flac', 'webm'] }],
    });
    if (file) { edRecord(); toast('Hangfájl betöltése…', 2000); send({ cmd: 'add_audio', path: String(file), scene, offset }); }
  },
  addRecordedAudio: (b64, name, scene, offset) => {
    edRecord();
    toast('Felvétel feldolgozása…', 2000);
    send({ cmd: 'add_audio_data', b64, name, scene, offset });
  },
  addOverlay: async (scene, offset) => {
    const { open } = await import('@tauri-apps/plugin-dialog');
    const file = await open({
      multiple: false, title: 'Fedővideó kiválasztása (pl. zöld hátteres előadó)',
      filters: [{ name: 'Videó', extensions: ['mp4', 'mov', 'webm', 'mkv', 'm4v', 'avi'] }],
    });
    if (file) { edRecord(); toast('Videó betöltése…', 2500); send({ cmd: 'add_overlay', path: String(file), scene, offset }); }
  },
  seek: t => seek(t),
  onTransport: updateTransport,
});
edHistButtons();

/* ------------------------------------------------------------------ settings & dialogs */
async function openSettings() {
  syncModelUI();
  const status = $('#settingsStatus');
  status.classList.remove('err'); status.textContent = '';
  invoke('key_kind').then(async kind => {
    if (kind === 'own') status.textContent = 'Saját Anthropic API-kulcsot használsz.';
    if (kind !== 'invite') return;
    status.textContent = 'Meghívókóddal használod a közös fiókot.';
    const code = await invoke('get_invite_code').catch(() => null);
    const { info } = code ? await inviteInfo(code) : {};
    if (info) status.textContent = `Meghívókóddal használod a közös fiókot (${info.name}). ${budgetText(info)}`;
  });
  send({ cmd: 'get_style' });
  state.env = await invoke('env_status');
  $('#projectsDir').textContent = state.env.projects_dir;
  $('#envDir').textContent = state.env.env_dir;
  $('#settings').showModal();
}

function wireEyeToggle(btnId, inpId) {
  $(btnId).onclick = () => {
    const inp = $(inpId);
    const show = inp.type === 'password';
    inp.type = show ? 'text' : 'password';
    $(btnId).innerHTML = icon(show ? 'eyeOff' : 'eye');
  };
}
wireEyeToggle('#btnKeyToggle1', '#keyInput');
wireEyeToggle('#btnKeyToggle2', '#keyInput2');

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
$('#btnStyleReset').onclick = () => fillStyle({
  text_font: 'TeX Gyre Bonum', math_font: 'bonum', background: '#000000',
  text_color: '#ffffff', palette: ['#58c4dd', '#f7d96f', '#fc6255'], notation: '',
});

$('#btnSettings').onclick = openSettings;
$('#btnSettingsClose').onclick = () => $('#settings').close();
$('#btnShortcuts').onclick = () => $('#shortcutsDialog').showModal();
$('#btnShortcutsClose').onclick = () => $('#shortcutsDialog').close();
$('#btnOpenProjects').onclick = async () => {
  const { revealItemInDir } = await import('@tauri-apps/plugin-opener');
  revealItemInDir(state.env.projects_dir).catch(() => toast('A mappa még nem létezik – az első animációval jön létre.'));
};
$('#btnSettingsSave').onclick = async e => {
  e.preventDefault();
  if ($('#keyInput2').value.trim()) {
    if (!(await saveKey($('#keyInput2'), $('#settingsStatus')))) return;
    await startEngine();
  }
  send({ cmd: 'set_style', style: readStyle() });
  const model = $('#modelSelect').value;
  if (model !== state.model) setModel(model);
  $('#settings').close();
};
$('#btnRepair').onclick = async () => {
  if (!confirm('Újratelepíted a Python- és LaTeX-környezetet? Ez néhány percig tart. A projektjeid megmaradnak.')) return;
  $('#settings').close();
  state.pid = null; await invoke('agent_stop');
  showSetup(); $$('.steps li').forEach(li => (li.className = ''));
  runInstall(true);
};
$('#btnRemoveEnv').onclick = async () => {
  if (!confirm('Törlöd a Python- és LaTeX-környezetet (kb. 600 MB)? A projektjeid megmaradnak; a következő indításkor újra le kell tölteni.')) return;
  state.pid = null;
  try {
    await invoke('env_remove'); toast('A környezet törölve.'); $('#settings').close();
    showSetup(); $$('.steps li').forEach(li => (li.className = '')); $('#btnInstall').disabled = false;
  } catch (err) { $('#settingsStatus').textContent = String(err); }
};

/* ------------------------------------------------------------------ metadata & usage */
function showMeta() {
  const el = $('#projMeta');
  if (!state.project) {
    el.hidden = false;
    el.textContent = `Új · ${state.newAspect}`;
    return;
  }
  el.hidden = false;
  el.textContent = `${state.project.aspect || '16:9'} · ${fmtUsd(state.project.cost || 0)}`;
  el.title = 'Képarány és a projekt eddigi API-költsége (a kézi szerkesztés és az export ingyenes)';
}

function onUsage(u) {
  if (u.cost == null) return activity(`API-hívás (${u.model}): ${fmtTok(u.input + u.cache_read + u.cache_write)} be, ${fmtTok(u.output)} ki`, 'cost');
  const inTok = u.input + u.cache_read + u.cache_write;
  const el = document.createElement('div');
  el.className = 'act cost';
  el.textContent = `API-hívás: ${fmtUsd(u.cost)} (${fmtTok(inTok)} be, ${fmtTok(u.cache_read)} cache · ${fmtTok(u.output)} ki)`;
  if (live) $('#messages').insertBefore(el, live.el); else $('#messages').appendChild(el);
  if (state.project) { state.project.cost = u.project_cost; showMeta(); }
  scrollChat();
}

/* ------------------------------------------------------------------ general wiring */
$('#btnInstall').onclick = () => runInstall(false);
$('#btnSaveKey').onclick = async () => { if (await saveKey($('#keyInput'), $('#keyStatus'))) afterEnv(); };
$('#keyInput').onkeydown = e => { if (e.key === 'Enter') $('#btnSaveKey').click(); };
$('#btnSignup').onclick = signup;
$('#signupName').onkeydown = e => { if (e.key === 'Enter') $('#signupGroup').focus(); };
$('#signupGroup').onkeydown = e => { if (e.key === 'Enter') signup(); };
$('#linkHaveKey').onclick = e => { e.preventDefault(); showKeyForm(true); };
$('#linkSignup').onclick = e => { e.preventDefault(); showKeyForm(false); };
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
  renderProjects();
  showEmpty();
  $('#starterPrompt').focus();
}

$('#composer').onsubmit = e => {
  e.preventDefault();
  const t = $('#input').value;
  if (t.trim() && !state.busy) { $('#input').value = ''; autoGrow($('#input')); submit(t); }
};
$('#input').oninput = () => autoGrow($('#input'));
$('#input').onkeydown = e => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); $('#composer').requestSubmit(); } };
$('#btnStop').onclick = () => send({ cmd: 'cancel' });
$('#modelQuick').onchange = e => setModel(e.target.value);

$('#title').onchange = () => { if (state.project && $('#title').value.trim()) send({ cmd: 'rename', title: $('#title').value.trim() }); };
$('#btnRevert').onclick = () => { if (!state.busy && state.viewing) send({ cmd: 'revert', version: state.viewing }); };

/* ------------------------------------------------------------------ keyboard shortcuts */
const typing = el => !!el && (el.isContentEditable || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' ||
  (el.tagName === 'INPUT' && !['checkbox', 'radio', 'range', 'color', 'button'].includes(el.type)));

document.addEventListener('keydown', e => {
  if (document.querySelector('dialog[open]')) return;
  const t = e.target;
  const mod = e.ctrlKey || e.metaKey;

  if (state.theater && e.key === 'Escape') { e.preventDefault(); setFullscreen(false); return; }
  if (e.key.toLowerCase() === 'f' && !mod && !e.altKey && !typing(t) && state.project && !$('#video').hidden) {
    e.preventDefault(); setFullscreen(!state.theater); return;
  }
  if (e.key === '?' && !mod && !e.altKey && !typing(t)) {
    e.preventDefault(); $('#shortcutsDialog').showModal(); return;
  }
  if ((e.key === ' ' || e.code === 'Space') && !mod && !e.altKey && !typing(t)) {
    if ($('#video').hidden) return;
    e.preventDefault(); timeline.togglePlay(); return;
  }
  if (!mod && !e.altKey && !typing(t) && !$('#video').hidden) {
    if (e.key === 'ArrowLeft') { e.preventDefault(); if (e.shiftKey) timeline.prevScene(); else stepVideo(-0.1); return; }
    if (e.key === 'ArrowRight') { e.preventDefault(); if (e.shiftKey) timeline.nextScene(); else stepVideo(0.1); return; }
    if (e.key.toLowerCase() === 'l') { e.preventDefault(); toggleLoop(); return; }
  }
  if (!mod && !e.altKey && !typing(t) && !t.closest('.chat, dialog') && timeline.handleKey(e)) {
    e.preventDefault(); return;
  }
  if (mod && e.key === 'Enter' && edPending() && edEditable() && !t.closest('.chat, #starter, #codeInput')) {
    e.preventDefault(); applyPendingTweaks(); return;
  }
  if (!mod || !state.project) return;
  const k = e.key.toLowerCase();
  if (k !== 'z' && k !== 'y') return;
  if (typing(t) && !t.closest('#editor, #timeline')) return;
  if (t.closest('#codeInput')) return;   // code textarea keeps native undo
  e.preventDefault();
  if (k === 'y' || e.shiftKey) edRedo(); else edUndo();
});
document.addEventListener('keyup', e => { if ((e.key === ' ' || e.code === 'Space') && !typing(e.target)) e.preventDefault(); });

/* ------------------------------------------------------------------ resizable splitters */
const panelDefaults = () => (window.innerWidth < 1180 ? { rail: 200, chat: 340 } : { rail: 236, chat: 390 });
let panels = (() => { try { return { ...panelDefaults(), ...JSON.parse(localStorage.getItem(LS_PANELS) || '{}') }; } catch { return panelDefaults(); } })();
function applyPanels(save = false) {
  if (!$('#app')) return;
  const W = window.innerWidth, MID = 480;
  const rail = Math.round(Math.min(Math.max(panels.rail, 175), 420, W - MID - 280));
  const chat = Math.round(Math.min(Math.max(panels.chat, 290), 760, W - MID - rail));
  $('#app').style.setProperty('--rail-w', Math.max(175, rail) + 'px');
  $('#app').style.setProperty('--chat-w', Math.max(290, chat) + 'px');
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

// Horizontal splitter between Preview Area and Studio Dock
let previewH = Number(localStorage.getItem(LS_PREVIEW_H)) || 46;
function applyPreviewH(save = false) {
  previewH = Math.min(76, Math.max(24, previewH));
  $('#previewArea')?.style.setProperty('--preview-h', previewH + '%');
  if (save) localStorage.setItem(LS_PREVIEW_H, String(Math.round(previewH)));
}
applyPreviewH();
const hSplit = $('#splitStage');
hSplit.onpointerdown = e => {
  e.preventDefault();
  hSplit.setPointerCapture(e.pointerId);
  hSplit.classList.add('drag'); document.body.classList.add('h-resizing');
  setFullscreen(false);
  const move = ev => {
    const r = $('#workspace').getBoundingClientRect();
    if (r.height > 0) {
      previewH = ((ev.clientY - r.top) / r.height) * 100;
      applyPreviewH();
    }
  };
  const up = () => {
    hSplit.classList.remove('drag'); document.body.classList.remove('h-resizing');
    hSplit.removeEventListener('pointermove', move); hSplit.removeEventListener('pointerup', up);
    applyPreviewH(true);
  };
  hSplit.addEventListener('pointermove', move); hSplit.addEventListener('pointerup', up);
};
hSplit.ondblclick = () => { previewH = 46; applyPreviewH(true); };

/* ------------------------------------------------------------------ range slider accent fill */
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
$$('input[type=range]').forEach(paintRange);

boot();
