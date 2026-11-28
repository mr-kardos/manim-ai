# Manim AI shared-key proxy

A free Cloudflare Worker that lets peers use Manim AI on **your** Anthropic account without ever
seeing your API key. Each peer gets a personal invite code (`mai_…`) that they paste into the app
instead of an API key.

```
App ──x-api-key: mai_…──▶ Worker (holds the real key) ──▶ api.anthropic.com
                          checks code, quota, request shape; meters cost per user
```

What the Worker enforces:

- only `POST /v1/messages` (streaming) and `GET /v1/me`; every other Anthropic endpoint is closed
- only the app's models, `max_tokens` ≤ 32000, exactly the `write_scene` / `edit_scene` tools,
  no server tools, and a system prompt whose hash you approved (`allow-prompt`)
- per-user daily and monthly dollar limits, a per-minute request limit, revocation
- cost is metered from the response stream with the same prices as `engine/manim_agent/config.py`

A peer can still send hand-made requests that look like Manim AI with their own code, but that
only spends their own limit and shows up in `usage`. Your key itself cannot leak from the app.

Cloudflare's free plan (100 000 requests/day, D1 included) never sleeps or shuts down a Worker
for inactivity.

## One-time setup (about 10 minutes)

1. **Anthropic Console:** create a separate workspace (e.g. "Manim AI shared"), create an API key
   in it, and set a monthly **spend limit** on the workspace. That is the hard ceiling even if
   everything else failed.
2. Create a free Cloudflare account at <https://dash.cloudflare.com/sign-up>.
3. In this folder:

   ```powershell
   cd proxy
   npm install
   npx wrangler login
   npx wrangler d1 create manim-ai-proxy
   ```

   Paste the printed `database_id` into `wrangler.toml`.
4. Create the tables, store the key, deploy:

   ```powershell
   npm run db:init
   npx wrangler secret put ANTHROPIC_KEY
   npm run deploy
   ```

   `secret put` asks for the key (from step 1); it is stored encrypted at Cloudflare only.
   `deploy` prints the URL, e.g. `https://manim-ai-proxy.<you>.workers.dev`.
5. Put that URL into `PROXY_URL` at the top of `src/main.js`, and release the app.
6. Approve the current system prompt (repeat after **every** release that changes
   `engine/manim_agent/prompts/system_prompt.md`, otherwise peers get "ismeretlen rendszerprompt"):

   ```powershell
   node admin.mjs allow-prompt
   ```

## Everyday use

```powershell
node admin.mjs add "Kiss Anna" --daily 2 --monthly 20
node admin.mjs list
node admin.mjs usage 7
node admin.mjs limit "Kiss Anna" --daily 5
node admin.mjs revoke "Kiss Anna"
node admin.mjs new-code "Kiss Anna"
```

`add` and `new-code` print the code once; send it privately. Limits are in USD, `none` means
unlimited. Days and months follow Hungarian time.

## Local testing

```powershell
npm run db:init:local
node admin.mjs allow-prompt --local
node admin.mjs add "Teszt" --local
```

Create `proxy/.dev.vars` (git-ignored) with `ANTHROPIC_KEY=sk-ant-…` and run `npm run dev`
(port 8787). Add `UPSTREAM=http://127.0.0.1:9000` to `.dev.vars` to send requests to a fake
Anthropic server instead. Point a dev build of the app at it with `PROXY_URL = 'http://127.0.0.1:8787'`.
