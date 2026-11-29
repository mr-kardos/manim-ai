#!/usr/bin/env node
// Admin commands for the Manim AI proxy's D1 database (runs `wrangler d1 execute`).
//
//   node admin.mjs add "Kiss Anna" [--daily 2] [--monthly 20]   new user, prints the invite code ONCE
//   node admin.mjs list                                         users with today's / this month's spend
//   node admin.mjs usage [days]                                 spend per user per day (default 30)
//   node admin.mjs limit "Kiss Anna" --daily 3 --monthly 30     change limits ("none" = unlimited)
//   node admin.mjs revoke "Kiss Anna" / unrevoke "Kiss Anna"
//   node admin.mjs new-code "Kiss Anna"                         replace a lost / leaked code
//   node admin.mjs allow-prompt [file] [--note v0.2.5]          accept this system_prompt.md (every release!)
//   node admin.mjs prompts                                      accepted prompt hashes
//   node admin.mjs set-group-code matek2026                     turn on self sign-up in the app ("off" = turn it off)
//   node admin.mjs set global-daily 10                          change a setting ("none" = no limit), see `settings`
//   node admin.mjs settings                                     show all settings
//
// Add --local to work on the `wrangler dev` database instead of the deployed one.

import { spawnSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const DB = 'manim-ai-proxy';
const DEFAULT_PROMPT = resolve(here, '../engine/manim_agent/prompts/system_prompt.md');

// ------------------------------------------------------------------ args
const argv = process.argv.slice(2);
const flags = {};
const pos = [];
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === '--local') flags.local = true;
  else if (a.startsWith('--')) flags[a.slice(2)] = argv[++i];
  else pos.push(a);
}
const [cmd, ...rest] = pos;

// ------------------------------------------------------------------ helpers
const wrangler = resolve(dirname(createRequire(import.meta.url).resolve('wrangler/package.json')), 'bin/wrangler.js');

function sql(statement) {
  const r = spawnSync(process.execPath,
    [wrangler, 'd1', 'execute', DB, flags.local ? '--local' : '--remote', '--json', '--command', statement],
    { cwd: here, encoding: 'utf8' });
  const out = r.stdout || '';
  const start = out.indexOf('[');
  if (r.status !== 0 || start < 0) {
    console.error(out + (r.stderr || ''));
    process.exit(1);
  }
  return JSON.parse(out.slice(start)).flatMap(x => x.results || []);
}

const q = s => `'${String(s).replace(/'/g, "''")}'`;
const sha256 = s => createHash('sha256').update(s, 'utf8').digest('hex');

function money(v, name) {
  if (v === undefined) return undefined;
  if (v === 'none') return 'NULL';
  const n = Number(String(v).replace(',', '.'));
  if (!Number.isFinite(n) || n < 0) { console.error(`--${name}: give a dollar amount or "none"`); process.exit(1); }
  return String(n);
}

function newCode() {
  // 160 random bits in Crockford base32: easy to paste, no look-alike characters
  const abc = '0123456789abcdefghjkmnpqrstvwxyz';
  return 'mai_' + [...randomBytes(32)].map(b => abc[b & 31]).join('');
}

function user(name) {
  if (!name) { console.error('Give the user\'s name (or id).'); process.exit(1); }
  const rows = sql(`SELECT id, name FROM users WHERE name = ${q(name)} OR CAST(id AS TEXT) = ${q(name)}`);
  if (!rows.length) { console.error(`No user called ${name}. See: node admin.mjs list`); process.exit(1); }
  return rows[0];
}

function printCode(name, code) {
  console.log(`\nInvite code for ${name} (shown only now, send it privately):\n\n    ${code}\n`);
  console.log('They paste it into Manim AI into the "Meghívókód vagy API-kulcs" field.');
}

// `set` names → settings keys (defaults mirror SETTING_DEFAULTS in src/index.js)
const SETTING_KEYS = {
  'global-daily': 'global_daily_usd', 'global-monthly': 'global_monthly_usd',
  'default-daily': 'default_daily', 'default-monthly': 'default_monthly',
  'signups-per-network': 'signup_per_ip_day', 'signups-per-day': 'signup_per_day',
};
const SETTING_DEFAULTS = { default_daily: '1', default_monthly: '10', signup_per_ip_day: '10', signup_per_day: '20' };
const SETTING_HELP = {
  'global-daily': 'USD per day for ALL users together',
  'global-monthly': 'USD per month for ALL users together',
  'default-daily': 'USD per day for a new user who signs up in the app',
  'default-monthly': 'USD per month for a new user who signs up in the app',
  'signups-per-network': 'sign-ups per day from one network address (a school shares one)',
  'signups-per-day': 'sign-ups per day in total',
};

const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/Budapest' }).format(new Date());

// ------------------------------------------------------------------ commands
switch (cmd) {
  case 'add': {
    const name = rest[0];
    if (!name) { console.error('Usage: node admin.mjs add "Name" [--daily 2] [--monthly 20]'); process.exit(1); }
    const daily = money(flags.daily ?? '2', 'daily');
    const monthly = money(flags.monthly ?? '20', 'monthly');
    const code = newCode();
    sql(`INSERT INTO users (name, code_hash, daily_usd, monthly_usd) VALUES (${q(name)}, ${q(sha256(code))}, ${daily}, ${monthly})`);
    printCode(name, code);
    break;
  }
  case 'new-code': {
    const u = user(rest[0]);
    const code = newCode();
    sql(`UPDATE users SET code_hash = ${q(sha256(code))} WHERE id = ${u.id}`);
    printCode(u.name, code);
    console.log('The old code stopped working.');
    break;
  }
  case 'list': {
    const rows = sql(`SELECT u.id, u.name, u.daily_usd AS daily, u.monthly_usd AS monthly,
        CASE u.revoked WHEN 1 THEN 'REVOKED' ELSE '' END AS status,
        CASE WHEN EXISTS (SELECT 1 FROM signups s WHERE s.user_id = u.id) THEN 'app' ELSE 'admin' END AS via,
        substr(u.created, 1, 10) AS joined,
        ROUND(COALESCE((SELECT cost_usd FROM usage WHERE user_id = u.id AND day = ${q(today)}), 0), 3) AS today,
        ROUND(COALESCE((SELECT SUM(cost_usd) FROM usage WHERE user_id = u.id AND day LIKE ${q(today.slice(0, 8) + '%')}), 0), 3) AS month,
        ROUND(COALESCE((SELECT SUM(cost_usd) FROM usage WHERE user_id = u.id), 0), 3) AS total
      FROM users u ORDER BY u.id`);
    console.table(rows);
    break;
  }
  case 'usage': {
    const days = Math.max(1, parseInt(rest[0] || '30', 10));
    const rows = sql(`SELECT g.day, u.name, g.requests, g.input_tokens AS input, g.output_tokens AS output,
        g.cache_read, g.cache_write, ROUND(g.cost_usd, 3) AS usd
      FROM usage g JOIN users u ON u.id = g.user_id
      WHERE g.day >= date(${q(today)}, '-${days - 1} days') ORDER BY g.day DESC, usd DESC`);
    console.table(rows);
    const sum = rows.reduce((s, r) => s + r.usd, 0);
    console.log(`Total in the last ${days} days: $${sum.toFixed(2)}`);
    break;
  }
  case 'limit': {
    const u = user(rest[0]);
    const sets = [];
    const d = money(flags.daily, 'daily');
    const m = money(flags.monthly, 'monthly');
    if (d !== undefined) sets.push(`daily_usd = ${d}`);
    if (m !== undefined) sets.push(`monthly_usd = ${m}`);
    if (!sets.length) { console.error('Give --daily and/or --monthly.'); process.exit(1); }
    sql(`UPDATE users SET ${sets.join(', ')} WHERE id = ${u.id}`);
    console.log(`Limits updated for ${u.name}.`);
    break;
  }
  case 'revoke':
  case 'unrevoke': {
    const u = user(rest[0]);
    sql(`UPDATE users SET revoked = ${cmd === 'revoke' ? 1 : 0} WHERE id = ${u.id}`);
    console.log(`${u.name}: ${cmd === 'revoke' ? 'revoked' : 'active again'}.`);
    break;
  }
  case 'allow-prompt': {
    const file = resolve(rest[0] || DEFAULT_PROMPT);
    // The engine reads the file with Python's read_text(), which turns \r\n and \r into \n.
    const text = readFileSync(file, 'utf8').replace(/\r\n?/g, '\n');
    const hash = sha256(text);
    const pkg = JSON.parse(readFileSync(resolve(here, '../package.json'), 'utf8'));
    const note = flags.note || `v${pkg.version}`;
    sql(`INSERT INTO prompts (hash, note) VALUES (${q(hash)}, ${q(note)}) ON CONFLICT(hash) DO UPDATE SET note = excluded.note`);
    console.log(`Accepted system prompt ${hash.slice(0, 12)}… (${note}).`);
    break;
  }
  case 'set-group-code': {
    const v = rest[0];
    if (!v) { console.error('Usage: node admin.mjs set-group-code <code>   (or "off")'); process.exit(1); }
    if (v === 'off') {
      sql(`DELETE FROM settings WHERE key = 'group_code_hash'`);
      console.log('Self sign-up is OFF. Existing users keep working.');
    } else {
      // the app sends it trimmed and lower-cased, so "Matek2026" and "matek2026 " both work
      const norm = v.trim().toLowerCase();
      if (norm.length < 6) { console.error('Use at least 6 characters.'); process.exit(1); }
      sql(`INSERT INTO settings (key, value) VALUES ('group_code_hash', ${q(sha256(norm))})
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
      console.log(`Self sign-up is ON with group code "${norm}". Tell it to your peers; existing users keep working.`);
    }
    break;
  }
  case 'set': {
    const key = SETTING_KEYS[rest[0]];
    if (!key || rest[1] === undefined) {
      console.error(`Usage: node admin.mjs set <${Object.keys(SETTING_KEYS).join('|')}> <number|none>`);
      process.exit(1);
    }
    const v = rest[1] === 'none' ? 'NULL' : q(money(rest[1], rest[0]));
    sql(`INSERT INTO settings (key, value) VALUES (${q(key)}, ${v}) ON CONFLICT(key) DO UPDATE SET value = excluded.value`);
    console.log(`${rest[0]} = ${rest[1]}`);
    break;
  }
  case 'settings': {
    const stored = Object.fromEntries(sql('SELECT key, value FROM settings').map(r => [r.key, r.value]));
    const rows = Object.entries(SETTING_KEYS).map(([name, key]) => ({
      setting: name,
      value: key in stored ? (stored[key] ?? 'none') : `${SETTING_DEFAULTS[key] ?? 'none'} (default)`,
      meaning: SETTING_HELP[name],
    }));
    rows.unshift({ setting: 'group code', value: stored.group_code_hash ? 'set (sign-up ON)' : 'not set (sign-up OFF)',
      meaning: 'node admin.mjs set-group-code …' });
    console.table(rows);
    break;
  }
  case 'prompts':
    console.table(sql('SELECT substr(hash, 1, 16) AS hash, note, added FROM prompts ORDER BY added'));
    break;
  default:
    console.log(readFileSync(fileURLToPath(import.meta.url), 'utf8').split('\n').slice(1, 18).map(l => l.replace(/^\/\/ ?/, '')).join('\n'));
}
