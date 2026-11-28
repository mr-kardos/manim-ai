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
