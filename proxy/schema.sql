-- D1 schema for the Manim AI proxy. Apply with:  npm run db:init   (or db:init:local)

CREATE TABLE IF NOT EXISTS users (
  id          INTEGER PRIMARY KEY AUTOINCREMENT,
  name        TEXT NOT NULL UNIQUE,
  code_hash   TEXT NOT NULL UNIQUE,          -- SHA-256 of the invite code; the code itself is never stored
  daily_usd   REAL,                          -- NULL = no limit
  monthly_usd REAL,
  revoked     INTEGER NOT NULL DEFAULT 0,
  created     TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE TABLE IF NOT EXISTS usage (
  user_id       INTEGER NOT NULL,
  day           TEXT NOT NULL,               -- YYYY-MM-DD, Hungarian time
  requests      INTEGER NOT NULL DEFAULT 0,
  input_tokens  INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  cache_write   INTEGER NOT NULL DEFAULT 0,
  cache_read    INTEGER NOT NULL DEFAULT 0,
  cost_usd      REAL NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day)
);

CREATE TABLE IF NOT EXISTS rate (
  user_id INTEGER PRIMARY KEY,
  win     INTEGER NOT NULL,                  -- minute number
  n       INTEGER NOT NULL
);

-- Settings changed with `node admin.mjs set …` / `set-group-code` (defaults in src/index.js)
CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT
);

-- Users who signed up themselves in the app (users added with `admin.mjs add` have no row here)
CREATE TABLE IF NOT EXISTS signups (
  user_id INTEGER PRIMARY KEY,
  ip_hash TEXT NOT NULL,                     -- SHA-256 of the network address, never the address itself
  day     TEXT NOT NULL
);

-- Sign-up attempts per network address per day (wrong group codes and successes)
CREATE TABLE IF NOT EXISTS reg_attempts (
  ip_hash TEXT NOT NULL,
  day     TEXT NOT NULL,
  fails   INTEGER NOT NULL DEFAULT 0,
  ok      INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (ip_hash, day)
);

-- SHA-256 of every system_prompt.md the proxy accepts (one row per released app version)
CREATE TABLE IF NOT EXISTS prompts (
  hash  TEXT PRIMARY KEY,
  note  TEXT,
  added TEXT NOT NULL DEFAULT (datetime('now'))
);
