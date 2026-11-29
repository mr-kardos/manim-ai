// Manim AI shared-key proxy (Cloudflare Worker).
//
// Peers' apps send their personal invite code (`mai_…`) as `x-api-key`. The Worker checks the
// code, the user's quota and that the request looks like a Manim AI request, then forwards it to
// Anthropic with the real key (the ANTHROPIC_KEY secret, never shipped in the app) and streams the
// answer back. Usage is metered from the stream and stored per user per day in D1.
//
// Routes:
//   POST /v1/messages   the only Anthropic endpoint passed through (stream: true only)
//   GET  /v1/me         who the code belongs to and how much of the budget is left (setup check)
//   POST /v1/register   self sign-up: {name, group_code} → {name, code, daily_usd, monthly_usd}
//                       (only while a group code is set with `admin.mjs set-group-code`)

const UPSTREAM = 'https://api.anthropic.com';

// USD per million tokens. Keep in sync with engine/manim_agent/config.py PRICES.
const PRICES = {
  'claude-sonnet-5-5': { input: 2.0, output: 10.0, cache_write: 2.5, cache_read: 0.1 },
  'claude-opus-5-5': { input: 4.0, output: 20.0, cache_write: 5.0, cache_read: 0.2 },
};
const MAX_TOKENS = 32000;                      // config.MAX_TOKENS
const TOOL_NAMES = ['write_scene', 'edit_scene'];
const TOP_KEYS = new Set(['model', 'max_tokens', 'system', 'tools', 'messages', 'stream',
  'output_config', 'tool_choice', 'metadata']);
const BLOCK_TYPES = new Set(['text', 'image', 'tool_use', 'tool_result', 'thinking', 'redacted_thinking']);
const MAX_PROJECT_BLOCK = 20000;               // chars in system[1] (the per-project block)
const MAX_BODY = 12 * 1024 * 1024;

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers': 'x-api-key, authorization, content-type, anthropic-version',
  'access-control-max-age': '86400',
};

export default {
  async fetch(req, env, ctx) {
    const url = new URL(req.url);
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    try {
      if (url.pathname === '/v1/me' && req.method === 'GET') return await me(req, env);
      if (url.pathname === '/v1/messages' && req.method === 'POST') return await messages(req, env, ctx);
      if (url.pathname === '/v1/register' && req.method === 'POST') return await register(req, env, ctx);
      return fail(404, 'not_found_error', 'not_found', 'Ismeretlen végpont.');
    } catch (e) {
      console.error(e && e.stack || e);
      return fail(500, 'api_error', 'proxy', 'Hiba a közös szerveren. Próbáld újra kicsit később.');
    }
  },
};

// ------------------------------------------------------------------ helpers

function fail(status, type, code, message) {
  // Anthropic's error shape, so the SDK raises a normal APIStatusError. The [manimai:code] tag lets
  // the app show the Hungarian message as is.
  return Response.json({ type: 'error', error: { type, message: `[manimai:${code}] ${message}` } },
    { status, headers: CORS });
}

async function sha256(text) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map(b => b.toString(16).padStart(2, '0')).join('');
}

const dayFmt = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Budapest' });
function today() { return dayFmt.format(new Date()); }    // YYYY-MM-DD, Hungarian time

const usd = x => (x == null ? '–' : '$' + Number(x).toFixed(2).replace('.', ','));

function cost(model, u) {
  const p = PRICES[model];
  if (!p) return 0;
  return ((u.input_tokens || 0) * p.input + (u.output_tokens || 0) * p.output
    + (u.cache_creation_input_tokens || 0) * p.cache_write
    + (u.cache_read_input_tokens || 0) * p.cache_read) / 1e6;
}

// Settings changed with `admin.mjs set …` (table `settings`); these apply until then.
// Total caps are NULL (none) by default: set them, they protect against unknown sign-ups.
const SETTING_DEFAULTS = {
  group_code_hash: null,          // NULL = self sign-up switched off
  default_daily: '1', default_monthly: '10',          // limits of a new self-signed-up user (USD)
  signup_per_ip_day: '10', signup_per_day: '20',      // sign-ups per network address / in total, per day
  global_daily_usd: null, global_monthly_usd: null,   // all users together (USD)
};
const num = v => (v == null || v === '' ? null : Number(v));

async function getSettings(env) {
  const { results } = await env.DB.prepare('SELECT key, value FROM settings').all();
  const s = { ...SETTING_DEFAULTS };
  for (const r of results || []) s[r.key] = r.value;
  return s;
}

function newCode() {
  // same alphabet as admin.mjs: 160 random bits, no look-alike characters
  const abc = '0123456789abcdefghjkmnpqrstvwxyz';
  return 'mai_' + [...crypto.getRandomValues(new Uint8Array(32))].map(b => abc[b & 31]).join('');
}

/** The user behind the request's invite code with today's and this month's spend, or a Response. */
async function lookup(req, env) {
  // the Python SDK (2.x) sends the key as a Bearer token, older SDKs and the app's fetch as x-api-key
  const bearer = (req.headers.get('authorization') || '').replace(/^Bearer\s+/i, '');
  const code = (req.headers.get('x-api-key') || bearer).trim();
  if (!code.startsWith('mai_')) return fail(401, 'authentication_error', 'bad_code', 'Ez a meghívókód nem érvényes.');
  const day = today();
  const user = await env.DB.prepare(
    `SELECT u.id, u.name, u.daily_usd, u.monthly_usd, u.revoked,
            COALESCE((SELECT cost_usd FROM usage WHERE user_id = u.id AND day = ?1), 0) AS today_usd,
            COALESCE((SELECT SUM(cost_usd) FROM usage WHERE user_id = u.id AND day LIKE ?2), 0) AS month_usd
       FROM users u WHERE u.code_hash = ?3`)
    .bind(day, day.slice(0, 8) + '%', await sha256(code)).first();
  if (!user) return fail(401, 'authentication_error', 'bad_code', 'Ez a meghívókód nem érvényes.');
  if (user.revoked) return fail(403, 'permission_error', 'revoked', 'Ezt a meghívókódot letiltották.');
  return user;
}

// ------------------------------------------------------------------ GET /v1/me

async function me(req, env) {
  const u = await lookup(req, env);
  if (u instanceof Response) return u;
  return Response.json({
    name: u.name, today_usd: u.today_usd, daily_usd: u.daily_usd,
    month_usd: u.month_usd, monthly_usd: u.monthly_usd,
  }, { headers: CORS });
}

// ------------------------------------------------------------------ POST /v1/register

/** "  kiss   anna " → "Kiss Anna"-like check: 2+ words of letters, 5–60 chars; null when invalid. */
function cleanName(v) {
  const n = String(v || '').normalize('NFC').replace(/\s+/g, ' ').trim();
  if (n.length < 5 || n.length > 60 || !n.includes(' ')) return null;
  if (!/^\p{L}[\p{L}\p{M} .'’-]*$/u.test(n)) return null;
  return n.replace(/(^|[ -])(\p{L})/gu, (_, sep, ch) => sep + ch.toUpperCase());   // "kiss anna" → "Kiss Anna"
}

async function bumpAttempt(env, ipHash, day, col) {
  await env.DB.prepare(
    `INSERT INTO reg_attempts (ip_hash, day, fails, ok) VALUES (?1, ?2, ?3, ?4)
     ON CONFLICT(ip_hash, day) DO UPDATE SET fails = fails + excluded.fails, ok = ok + excluded.ok`)
    .bind(ipHash, day, col === 'fails' ? 1 : 0, col === 'ok' ? 1 : 0).run();
}

async function notify(env, text) {
  if (!env.NOTIFY_WEBHOOK) return;
  let url = env.NOTIFY_WEBHOOK, body;
  const u = new URL(url);
  if (u.hostname === 'api.telegram.org') {
    // https://api.telegram.org/bot<TOKEN>/sendMessage?chat_id=<ID>: Telegram wants chat_id + text in the body
    body = { chat_id: u.searchParams.get('chat_id'), text };
    u.search = '';
    url = u.toString();
  } else {
    body = { content: text, text };   // Discord reads `content`, Slack and most chat webhooks read `text`
  }
  try {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (!r.ok) console.error('notify failed', r.status, (await r.text()).slice(0, 200));
  } catch (e) {
    console.error('notify failed', e);
  }
}

async function register(req, env, ctx) {
  const s = await getSettings(env);
  if (!s.group_code_hash)
    return fail(403, 'permission_error', 'signup_off', 'Az önálló regisztráció most ki van kapcsolva. Kérj meghívókódot attól, akitől az appot kaptad.');

  let b = null;
  try { b = await req.json(); } catch { /* handled below */ }
  const name = cleanName(b && b.name);
  if (!name) return fail(400, 'invalid_request_error', 'bad_name', 'Add meg a teljes neved (vezetéknév és keresztnév, csak betűk).');
  const group = String((b && b.group_code) || '').trim().toLowerCase();

  const day = today();
  const ipHash = await sha256('manimai:' + (req.headers.get('cf-connecting-ip') || 'unknown'));
  const att = (await env.DB.prepare('SELECT fails, ok FROM reg_attempts WHERE ip_hash = ?1 AND day = ?2')
    .bind(ipHash, day).first()) || { fails: 0, ok: 0 };
  if (att.fails >= 10)
    return fail(429, 'rate_limit_error', 'signup_rate', 'Túl sok hibás próbálkozás. Holnap próbáld újra.');
  if (!group || await sha256(group) !== s.group_code_hash) {
    await bumpAttempt(env, ipHash, day, 'fails');
    return fail(403, 'permission_error', 'bad_group', 'Hibás csoportkód. Kérdezd meg attól, akitől az appot kaptad.');
  }
  const perIp = num(s.signup_per_ip_day), perDay = num(s.signup_per_day);   // null = no limit
  if (perIp != null && att.ok >= perIp)
    return fail(429, 'rate_limit_error', 'signup_rate', 'Erről a hálózatról ma már sokan regisztráltak. Holnap próbáld újra, vagy kérj meghívókódot.');
  const total = await env.DB.prepare('SELECT COUNT(*) AS n FROM signups WHERE day = ?1').bind(day).first();
  if (perDay != null && total.n >= perDay)
    return fail(429, 'rate_limit_error', 'signup_rate', 'Ma már túl sokan regisztráltak. Holnap próbáld újra, vagy kérj meghívókódot.');

  // names are unique: a second "Kiss Anna" (or Anna again after a revoke) becomes "Kiss Anna (2)"
  const code = newCode();
  const daily = num(s.default_daily), monthly = num(s.default_monthly);
  let user = null;
  for (let i = 1; i <= 50 && !user; i++) {
    const candidate = i === 1 ? name : `${name} (${i})`;
    user = await env.DB.prepare(
      `INSERT INTO users (name, code_hash, daily_usd, monthly_usd) VALUES (?1, ?2, ?3, ?4)
       ON CONFLICT(name) DO NOTHING RETURNING id, name`).bind(candidate, await sha256(code), daily, monthly).first();
  }
  if (!user) return fail(409, 'invalid_request_error', 'name_taken', 'Ezzel a névvel már túl sokan regisztráltak.');
  await env.DB.prepare('INSERT INTO signups (user_id, ip_hash, day) VALUES (?1, ?2, ?3)').bind(user.id, ipHash, day).run();
  await bumpAttempt(env, ipHash, day, 'ok');
  ctx.waitUntil(notify(env, `Manim AI: új regisztráció – ${user.name} (#${user.id}). Letiltás: node admin.mjs revoke ${user.id}`));

  return Response.json({ name: user.name, code, daily_usd: daily, monthly_usd: monthly }, { headers: CORS });
}

// ------------------------------------------------------------------ POST /v1/messages

/** Why this body is not a Manim AI request, or null when it is. */
async function rejectReason(b, env) {
  if (!b || typeof b !== 'object' || Array.isArray(b)) return 'a kérés nem JSON objektum';
  for (const k of Object.keys(b)) if (!TOP_KEYS.has(k)) return `nem engedett mező: ${k}`;
  if (!PRICES[b.model]) return `nem engedett modell: ${b.model}`;
  if (!Number.isInteger(b.max_tokens) || b.max_tokens < 1 || b.max_tokens > MAX_TOKENS) return 'túl nagy max_tokens';
  if (b.stream !== true) return 'csak streamelt kérés engedett';
  if (b.output_config != null && (typeof b.output_config !== 'object'
      || Object.keys(b.output_config).some(k => k !== 'effort'))) return 'nem engedett output_config';
  if (b.tool_choice != null && !(b.tool_choice.type === 'none' && Object.keys(b.tool_choice).length === 1)) return 'nem engedett tool_choice';

  const tools = b.tools;
  if (!Array.isArray(tools) || tools.length !== TOOL_NAMES.length
      || tools.some((t, i) => !t || t.name !== TOOL_NAMES[i] || t.type)) return 'nem engedett eszközök';

  const sys = b.system;
  if (!Array.isArray(sys) || sys.length < 1 || sys.length > 2 || sys.some(s => !s || s.type !== 'text' || typeof s.text !== 'string')) return 'hibás system';
  if (sys[1] && sys[1].text.length > MAX_PROJECT_BLOCK) return 'túl hosszú projektleírás';
  const known = await env.DB.prepare('SELECT 1 FROM prompts WHERE hash = ?1').bind(await sha256(sys[0].text)).first();
  if (!known) return 'ismeretlen rendszerprompt (régi vagy módosított app?)';

  if (!Array.isArray(b.messages) || !b.messages.length) return 'nincs üzenet';
  for (const m of b.messages) {
    if (!m || (m.role !== 'user' && m.role !== 'assistant')) return 'hibás üzenet';
    if (typeof m.content === 'string') continue;
    if (!Array.isArray(m.content)) return 'hibás üzenet';
    for (const c of m.content) {
      if (!c || !BLOCK_TYPES.has(c.type)) return `nem engedett tartalom: ${c && c.type}`;
      if (c.type === 'image' && c.source && c.source.type !== 'base64') return 'csak beágyazott kép engedett';
      if (c.type === 'tool_result' && Array.isArray(c.content)
          && c.content.some(x => !x || (x.type !== 'text' && x.type !== 'image'))) return 'nem engedett eszközválasz';
    }
  }
  return null;
}

async function bumpRate(env, userId) {
  const win = Math.floor(Date.now() / 60000);
  const row = await env.DB.prepare(
    `INSERT INTO rate (user_id, win, n) VALUES (?1, ?2, 1)
     ON CONFLICT(user_id) DO UPDATE SET n = CASE WHEN win = excluded.win THEN n + 1 ELSE 1 END, win = excluded.win
     RETURNING n`).bind(userId, win).first();
  return row ? row.n : 1;
}

function record(env, userId, cols) {
  const c = { requests: 0, input_tokens: 0, output_tokens: 0, cache_write: 0, cache_read: 0, cost_usd: 0, ...cols };
  return env.DB.prepare(
    `INSERT INTO usage (user_id, day, requests, input_tokens, output_tokens, cache_write, cache_read, cost_usd)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
     ON CONFLICT(user_id, day) DO UPDATE SET
       requests = requests + excluded.requests,
       input_tokens = input_tokens + excluded.input_tokens,
       output_tokens = output_tokens + excluded.output_tokens,
       cache_write = cache_write + excluded.cache_write,
       cache_read = cache_read + excluded.cache_read,
       cost_usd = cost_usd + excluded.cost_usd`)
    .bind(userId, today(), c.requests, c.input_tokens, c.output_tokens, c.cache_write, c.cache_read, c.cost_usd)
    .run().catch(e => console.error('usage write failed', e));
}

async function messages(req, env, ctx) {
  const user = await lookup(req, env);
  if (user instanceof Response) return user;

  if (user.daily_usd != null && user.today_usd >= user.daily_usd)
    return fail(403, 'permission_error', 'quota_day', `Elérted a mai keretedet (${usd(user.daily_usd)}). Holnap újra használhatod.`);
  if (user.monthly_usd != null && user.month_usd >= user.monthly_usd)
    return fail(403, 'permission_error', 'quota_month', `Elérted a havi keretedet (${usd(user.monthly_usd)}). Jövő hónapban újra használhatod.`);
  const s = await getSettings(env);
  const gDay = num(s.global_daily_usd), gMonth = num(s.global_monthly_usd);
  if (gDay != null || gMonth != null) {
    const day = today();
    const g = await env.DB.prepare(
      `SELECT COALESCE(SUM(CASE WHEN day = ?1 THEN cost_usd END), 0) AS d, COALESCE(SUM(cost_usd), 0) AS m
         FROM usage WHERE day LIKE ?2`).bind(day, day.slice(0, 8) + '%').first();
    if (gDay != null && g.d >= gDay)
      return fail(403, 'permission_error', 'quota_all_day', 'A közös keret mára elfogyott. Holnap újra használhatod.');
    if (gMonth != null && g.m >= gMonth)
      return fail(403, 'permission_error', 'quota_all_month', 'A közös keret erre a hónapra elfogyott. Jövő hónapban újra használhatod.');
  }
  const perMin = Number(env.RATE_PER_MIN || 20);
  if (await bumpRate(env, user.id) > perMin)
    return fail(429, 'rate_limit_error', 'rate', 'Túl sok kérés egy perc alatt. Várj egy kicsit.');

  if (Number(req.headers.get('content-length') || 0) > MAX_BODY)
    return fail(413, 'request_too_large', 'too_large', 'Túl nagy kérés.');
  const text = await req.text();
  if (text.length > MAX_BODY) return fail(413, 'request_too_large', 'too_large', 'Túl nagy kérés.');
  let body;
  try { body = JSON.parse(text); } catch { body = null; }
  const why = await rejectReason(body, env);
  if (why) return fail(400, 'invalid_request_error', 'shape', `Ezt a kérést a közös szerver nem engedi: ${why}.`);

  const upstream = await fetch((env.UPSTREAM || UPSTREAM) + '/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': env.ANTHROPIC_KEY,
      'anthropic-version': req.headers.get('anthropic-version') || '2023-06-01',
    },
    body: text,   // forward the original bytes: no re-serialising (CPU)
  });

  if (!upstream.ok) {
    const errText = await upstream.text();
    if (upstream.status === 401 || upstream.status === 403)
      return fail(502, 'api_error', 'shared_key', 'A közös kulcs nem működik. Szólj annak, akitől a meghívókódot kaptad.');
    if (/credit balance|billing|spend limit|usage limit/i.test(errText))
      return fail(402, 'billing_error', 'shared_credit', 'A közös fiók kerete elfogyott. Szólj annak, akitől a meghívókódot kaptad.');
    return new Response(errText, { status: upstream.status, headers: { ...CORS, 'content-type': 'application/json' } });
  }

  const model = body.model;
  const metered = upstream.body.pipeThrough(meter(
    u => ctx.waitUntil(record(env, user.id, {
      requests: 1,
      input_tokens: u.input_tokens || 0,
      cache_write: u.cache_creation_input_tokens || 0,
      cache_read: u.cache_read_input_tokens || 0,
      cost_usd: cost(model, { ...u, output_tokens: 0 }),
    })),
    out => ctx.waitUntil(record(env, user.id, { output_tokens: out, cost_usd: cost(model, { output_tokens: out }) })),
  ));
  const headers = new Headers(CORS);
  headers.set('content-type', upstream.headers.get('content-type') || 'text/event-stream');
  headers.set('cache-control', 'no-cache');
  const rid = upstream.headers.get('request-id');
  if (rid) headers.set('request-id', rid);
  return new Response(metered, { status: upstream.status, headers });
}

/**
 * Passes the SSE stream through unchanged and reports usage: input/cache tokens from
 * message_start, the final output token count from message_delta. Only those two event lines are
 * JSON-parsed; text deltas are just scanned (keeps CPU time low on the free plan).
 */
function meter(onStart, onOutput) {
  const dec = new TextDecoder();
  let buf = '';
  const scan = line => {
    if (!line.startsWith('data:')) return;
    const start = line.includes('"message_start"');
    if (!start && !line.includes('"message_delta"')) return;
    try {
      const ev = JSON.parse(line.slice(5));
      if (ev.type === 'message_start' && ev.message && ev.message.usage) onStart(ev.message.usage);
      else if (ev.type === 'message_delta' && ev.usage && ev.usage.output_tokens != null) onOutput(ev.usage.output_tokens);
    } catch { /* not the event we want */ }
  };
  return new TransformStream({
    transform(chunk, ctl) {
      ctl.enqueue(chunk);
      buf += dec.decode(chunk, { stream: true });
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        scan(buf.slice(0, i).replace(/\r$/, ''));
        buf = buf.slice(i + 1);
      }
    },
    flush() { if (buf) scan(buf); },
  });
}
