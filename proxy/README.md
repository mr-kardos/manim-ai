# Manim AI shared-key proxy: step-by-step guide

This folder holds a small server program (a **Cloudflare Worker**) that lets your peers use Manim
AI on **your** Anthropic account without ever seeing your API key.

- You keep the real Anthropic key. It is stored only at Cloudflare, encrypted.
- Each peer gets a personal **invite code** that looks like `mai_0123456789abcdefghjkmnpqrstvwx`.
  Either they sign up in the app with their name and a shared group code and the app gets the
  code by itself ([step 11 A](#a-automatic-sign-up-with-a-group-code-recommended)), or you make
  the code and they paste it in.
- The Worker checks the code, checks the person's spending limit, and forwards the request to
  Anthropic with your key. It records how much each person spent.
- If a code leaks or someone overuses it, you switch off that one code. Nobody else is affected.

```
Peer's app ──(invite code)──▶ Cloudflare Worker ──(your real key)──▶ Anthropic
                               checks the code and the limits,
                               records the cost per person
```

Everything here is free. Cloudflare's free plan allows 100 000 requests a day, which is far more
than you need, and it **never** switches a Worker off for inactivity.

The whole setup takes about 20–30 minutes, and you only do it once.

---

## Contents

1. [Before you start](#1-before-you-start)
2. [Make a separate key in the Anthropic Console](#2-make-a-separate-key-in-the-anthropic-console)
3. [Create a free Cloudflare account](#3-create-a-free-cloudflare-account)
4. [Install the tools and log in to Cloudflare](#4-install-the-tools-and-log-in-to-cloudflare)
5. [Create the database](#5-create-the-database)
6. [Put the Worker online](#6-put-the-worker-online)
7. [Give the Worker your Anthropic key](#7-give-the-worker-your-anthropic-key)
8. [Approve the app's system prompt](#8-approve-the-apps-system-prompt)
9. [Make an invite code for yourself and test it](#9-make-an-invite-code-for-yourself-and-test-it)
10. [Connect the app to the Worker](#10-connect-the-app-to-the-worker)
11. [Invite your peers](#11-invite-your-peers)
12. [Everyday commands](#12-everyday-commands)
13. [After every app release](#13-after-every-app-release)
14. [Troubleshooting](#14-troubleshooting)
15. [What is protected and what is not](#15-what-is-protected-and-what-is-not)
16. [Testing on your own computer (optional)](#16-testing-on-your-own-computer-optional)

---

## 1. Before you start

You need:

- **Node.js**. You already have it, because you build the app with `npm`. To check, open
  PowerShell and run the command below. It should print a version such as `v22.23.5`.

  ```powershell
  node -v
  ```

- **This repository** on your computer: `C:\Users\kardo\manim-ai`.
- **An email address** for the Cloudflare account.
- **Access to the Anthropic Console** (console.anthropic.com) with the account your peers will
  share.

All commands in this guide go into **PowerShell**. Paste each one, press Enter, and wait for it
to finish before you run the next one.

---

## 2. Make a separate key in the Anthropic Console

You will make a new key just for the Worker, in its own **workspace** with a **spend limit**. The
spend limit is your safety net: whatever happens, Anthropic never charges more than that amount
per month for this workspace.

1. Go to <https://console.anthropic.com> and log in.
2. Open **Settings** (bottom left), then **Workspaces**.
3. Click **Create workspace** and name it, for example, `Manim AI shared`.
4. Open the new workspace and find its **Limits** (it may be called "Spend limit"). Set a
   **monthly spend limit**, for example `$30`. Pick an amount you are fine losing in the worst case.
5. Go to **Settings → API keys** and click **Create key**.
   - **Workspace:** choose `Manim AI shared`. This matters, because the spend limit applies only
     to keys in this workspace.
   - **Name:** for example `manim-ai-proxy`.
6. Copy the key (it starts with `sk-ant-…`) and keep it in a safe place for a few minutes. You
   need it in [step 7](#7-give-the-worker-your-anthropic-key). The Console shows it only once.

> Don't put this key in the app and don't send it to anyone. Only the Worker gets it.

The Console's menus may be named a little differently from what is written here. You are looking
for: a new workspace, a monthly limit on it, and a key inside it.

---

## 3. Create a free Cloudflare account

1. Go to <https://dash.cloudflare.com/sign-up>.
2. Sign up with your email address and a password, then confirm the email Cloudflare sends you.
3. If it asks what you want to do, skip it or choose the free plan. You don't need a domain name.

That's all on the website. Everything else happens in PowerShell.

---

## 4. Install the tools and log in to Cloudflare

1. Go to this folder:

   ```powershell
   cd C:\Users\kardo\manim-ai\proxy
   ```

2. Install Wrangler, Cloudflare's command-line tool. It goes into this folder only, not onto the
   whole computer. This takes a minute.

   ```powershell
   npm install
   ```

3. Log in to Cloudflare:

   ```powershell
   npx wrangler login
   ```

   A browser window opens and asks you to allow Wrangler to access your Cloudflare account. Click
   **Allow**. Back in PowerShell you should see `Successfully logged in`.

   If you get the error *"running scripts is disabled on this system"*, see
   [Troubleshooting](#14-troubleshooting).

4. Check that the login worked. It prints your email address:

   ```powershell
   npx wrangler whoami
   ```

---

## 5. Create the database

The Worker keeps its data (people, limits, spending) in a small free database called **D1**.

1. Create it. `eeur` asks Cloudflare to keep it in Eastern Europe, close to you.

   ```powershell
   npx wrangler d1 create manim-ai-proxy --location eeur
   ```

   If Wrangler asks whether it should add the database to your config file for you, answer **No**
   (`n`). You will paste it in yourself in the next step, which avoids a duplicate entry.

   The output contains a block like this:

   ```toml
   [[d1_databases]]
   binding = "DB"
   database_name = "manim-ai-proxy"
   database_id = "4f1c2a9e-1234-5678-9abc-def012345678"
   ```

2. Copy the **`database_id`** value, the long text in quotes.
3. Open [wrangler.toml](wrangler.toml) in this folder, in VS Code or Notepad. Find this line:

   ```toml
   database_id = "00000000-0000-0000-0000-000000000000"
   ```

   Replace the zeros with your id, keeping the quotes, and save the file.

4. Create the tables in the database:

   ```powershell
   npm run db:init
   ```

   If it asks *"This process may take some time… Ok to proceed?"*, answer **y**. At the end it
   should say the commands ran successfully.

---

## 6. Put the Worker online

```powershell
npm run deploy
```

- **First time only:** Cloudflare may ask you to register a **workers.dev subdomain**, which is
  your own name in the web address. Pick something short, for example your nickname. You can also
  do this on the Cloudflare dashboard under **Workers & Pages**.
- At the end, the output shows the Worker's web address, for example:

  ```
  https://manim-ai-proxy.krisz.workers.dev
  ```

  It always has three parts: `manim-ai-proxy` (the Worker's name), then your subdomain, then
  `workers.dev`. Copy it exactly as printed; leaving out the first part gives
  *"Could not resolve host"*.

  **Write this address down.** It is your **proxy URL**. You need it in steps 9 and 10.
  It is not a secret: without an invite code, nobody can do anything with it.

---

## 7. Give the Worker your Anthropic key

```powershell
npx wrangler secret put ANTHROPIC_KEY
```

1. It asks `Enter a secret value:`.
2. Paste the `sk-ant-…` key from [step 2](#2-make-a-separate-key-in-the-anthropic-console). In
   PowerShell you can paste with **right-click** or **Ctrl+V**. **Nothing appears on screen while
   you paste.** That is normal, because the key is hidden. Press **Enter**.
3. It should say `Success! Uploaded secret ANTHROPIC_KEY`.

The key is now stored encrypted at Cloudflare. It is not in any file on your computer or in the
repository, and nobody can read it back, not even you. To change it later, run the same command
again with a new key.

You can now delete the key from wherever you kept it in step 2.

---

## 8. Approve the app's system prompt

The Worker only accepts requests that carry the app's own system prompt
(`engine/manim_agent/prompts/system_prompt.md`). This stops people from using their invite code as
a general-purpose Claude chat. Tell the Worker which prompt is the real one:

```powershell
node admin.mjs allow-prompt
```

It prints something like `Accepted system prompt 13476876e423… (v0.2.4).`

You have to repeat this after every app release that changes the system prompt. See
[step 13](#13-after-every-app-release).

---

## 9. Make an invite code for yourself and test it

1. Make a code for yourself. The limits are in US dollars.

   ```powershell
   node admin.mjs add "Krisz" --daily 5 --monthly 50
   ```

   It prints the code **only once**:

   ```
   Invite code for Krisz (shown only now, send it privately):

       mai_0123456789abcdefghjkmnpqrstvwx
   ```

2. Test it. Put your own proxy URL and your own code in the command below:

   ```powershell
   curl.exe -H "x-api-key: mai_0123456789abcdefghjkmnpqrstvwx" https://manim-ai-proxy.krisz.workers.dev/v1/me
   ```

   (`curl.exe` comes with Windows and works in both PowerShell and Command Prompt.)

   If everything is set up, it shows your name and limits:

   ```
   {"name":"Krisz","today_usd":0,"daily_usd":5,"month_usd":0,"monthly_usd":50}
   ```

   If you get an error instead, see [Troubleshooting](#14-troubleshooting).

---

## 10. Connect the app to the Worker

The app has to know your proxy URL.

1. Open [src/main.js](../src/main.js) and find this line near the top:

   ```js
   const PROXY_URL = '';
   ```

2. Put your proxy URL between the quotes, **without a `/` at the end**:

   ```js
   const PROXY_URL = 'https://manim-ai-proxy.krisz.workers.dev';
   ```

3. Save the file.
4. Test it on your computer first. Close the installed Manim AI, then run:

   ```powershell
   cd C:\Users\kardo\manim-ai
   ```

   ```powershell
   npm run tauri dev
   ```

   Open **Beállítások** (top bar). Paste your `mai_…` code into the **Meghívókód vagy
   API-kulcs** field and click **Mentés**. The status line should show your name and your
   remaining daily budget. Then make a short test animation.

   This replaces your own API key in the app. To switch back later, paste your `sk-ant-…` key into
   the same field.

5. If it works, release a new version as usual: bump the version, push, and run the
   "Build installers" workflow (see the Release process in `CLAUDE.md`). Your peers need this new
   version, because older versions don't know the proxy URL.

---

## 11. Invite your peers

There are two ways. **A** is the easy one: peers sign themselves up in the app and you only keep
an eye on the list. **B** is the manual way: you make each code yourself. They work side by side.

### A. Automatic sign-up with a group code (recommended)

How it works for a peer: they install the app, and the first window asks for their **full name**
and the **group code** („csoportkód”). They click **Belépés**, and their personal code is created
and saved in the app automatically. They never see or copy a code.

The group code is one shared word that you tell your peers once (in person, or in your own group
chat). It stops strangers who find the app on GitHub from signing up.

**One-time setup** (needs app version 0.2.6 or newer on your peers' computers):

1. Go to the proxy folder:

   ```powershell
   cd C:\Users\kardo\manim-ai\proxy
   ```

2. Add the new tables to the database. This is safe to run again; it never deletes anything.

   ```powershell
   npm run db:init
   ```

3. Put the new Worker online:

   ```powershell
   npm run deploy
   ```

4. **Set a total limit for everyone together.** This is your protection if the group code leaks:
   whatever happens, all users together can't spend more than this. Pick amounts below the
   workspace spend limit from [step 2](#2-make-a-separate-key-in-the-anthropic-console).

   ```powershell
   node admin.mjs set global-daily 10
   ```

   ```powershell
   node admin.mjs set global-monthly 60
   ```

5. Choose the group code and switch sign-up on. Use at least 6 characters; capital letters and
   spaces at the ends don't matter.

   ```powershell
   node admin.mjs set-group-code matek2026
   ```

6. Check everything:

   ```powershell
   node admin.mjs settings
   ```

7. **Optional: get a message for every sign-up.** If you use Discord, open your server's
   **Server Settings → Integrations → Webhooks → New Webhook**, pick a channel and click
   **Copy Webhook URL**. Then:

   ```powershell
   npx wrangler secret put NOTIFY_WEBHOOK
   ```

   Paste the webhook address when it asks. From now on, every sign-up posts a line like
   *„Manim AI: új regisztráció – Kiss Anna (#12). Letiltás: node admin.mjs revoke 12”*.
   (A Slack incoming-webhook address works too.)

   **Telegram instead of Discord:**

   1. In Telegram, open **@BotFather**, send `/newbot`, and choose a name and a username ending in
      `bot`. BotFather replies with a **token** like `123456789:AAH…`. Keep it private.
   2. Open your bot from the link in BotFather's reply and send it any message, e.g. `szia`.
   3. In a browser, open `https://api.telegram.org/bot<TOKEN>/getUpdates` (your token in place of
      `<TOKEN>`, directly after `bot`). Find `"chat":{"id":123456789` — that number is your
      **chat id**. If the page shows `"result":[]`, send the bot another message and reload.
   4. Run `npx wrangler secret put NOTIFY_WEBHOOK` and paste:
      `https://api.telegram.org/bot<TOKEN>/sendMessage?chat_id=<CHAT_ID>`

   **Test it** with a made-up sign-up (put your group code in), then remove the test user:

   ```powershell
   curl.exe -X POST -H "content-type: application/json" -d "{\"name\":\"Teszt Elek\",\"group_code\":\"YOURGROUPCODE\"}" https://manim-ai-proxy.manim-ai-krisz.workers.dev/v1/register
   ```

   ```powershell
   node admin.mjs revoke "Teszt Elek"
   ```

   If no message arrives, run `npx wrangler tail`, repeat the sign-up with another name, and look
   for a `notify failed` line: it shows what Telegram or Discord answered.

**Your everyday job:** look at `node admin.mjs list` now and then. The **via** column says `app`
for people who signed themselves up. If you don't recognise a name, switch it off:

```powershell
node admin.mjs revoke 12
```

(You can use the number from the **id** column or the exact name.) If you switched off someone by
mistake, they see a message in the app with an **Újra regisztrálok** button and can sign up again
with the group code. Their new account is listed as, for example, `Kiss Anna (2)`.

**Default limits for new sign-ups** are $1 a day and $10 a month. Raise them for people you know:

```powershell
node admin.mjs limit "Kiss Anna" --daily 3 --monthly 30
```

or change the default for everyone who signs up from now on:

```powershell
node admin.mjs set default-daily 2
```

**Sign-up limits:** at most 10 sign-ups a day from one network address (a school's Wi-Fi counts as
one address) and 20 a day in total. Change them with `set signups-per-network` and
`set signups-per-day`.

**If the group code leaks**, change it. People who already signed up keep working:

```powershell
node admin.mjs set-group-code ujkod2027
```

To switch self sign-up off completely:

```powershell
node admin.mjs set-group-code off
```

A message you can send your peers (in Hungarian):

> Szia! Itt a Manim AI: https://github.com/mr-kardos/matekos-animacio/releases
> Telepítsd, és az első indításnál add meg a teljes neved és ezt a csoportkódot: `matek2026`
> A kódot ne add tovább senkinek.

### B. Make a code by hand

For each person:

1. Make a code. The defaults are $2 a day and $20 a month. Change them with `--daily` and
   `--monthly`.

   ```powershell
   node admin.mjs add "Kiss Anna"
   ```

2. Send the code to that person **privately** (direct message, not a group chat).
   Each code belongs to one person, so you can see who spent what.

A message you can send them (in Hungarian):

> Szia! Itt a Manim AI: https://github.com/mr-kardos/matekos-animacio/releases
> Telepítsd, az első indításnál kattints a „Van már meghívókódom vagy saját API-kulcsom” linkre,
> és másold be ezt a meghívókódot: `mai_…`
> Ne add tovább senkinek, ez a te személyes kódod. Naponta $2 a kereted.

If someone loses their code, give them a new one. The old one stops working at once:

```powershell
node admin.mjs new-code "Kiss Anna"
```

---

## 12. Everyday commands

Run these from `C:\Users\kardo\manim-ai\proxy`.

| What you want | Command |
|---|---|
| Add a person | `node admin.mjs add "Name" --daily 2 --monthly 20` |
| See everyone and their spending | `node admin.mjs list` |
| See spending per day (last 7 days) | `node admin.mjs usage 7` |
| Change someone's limits | `node admin.mjs limit "Name" --daily 5 --monthly 40` |
| Remove a limit | `node admin.mjs limit "Name" --daily none` |
| Switch someone off | `node admin.mjs revoke "Name"` |
| Switch them back on | `node admin.mjs unrevoke "Name"` |
| Replace a lost or leaked code | `node admin.mjs new-code "Name"` |
| List approved system prompts | `node admin.mjs prompts` |
| Switch self sign-up on / change the group code | `node admin.mjs set-group-code matek2026` |
| Switch self sign-up off | `node admin.mjs set-group-code off` |
| Total limit for everyone together | `node admin.mjs set global-daily 10` / `set global-monthly 60` |
| Limits for new sign-ups | `node admin.mjs set default-daily 1` / `set default-monthly 10` |
| See all settings | `node admin.mjs settings` |
| Show all commands | `node admin.mjs` |

Good to know:

- Days and months follow **Hungarian time**, so the daily limit resets at midnight.
- A request that is already running finishes even if it goes over the limit. The next one is
  refused. So someone can go over their limit by the cost of one request (usually a few cents,
  at most about $1).
- Everyone can make at most 20 requests a minute. To change this, edit `RATE_PER_MIN` in
  [wrangler.toml](wrangler.toml) and run `npm run deploy` again.
- For the overall bill, also check the **Usage** page in the Anthropic Console.

---

## 13. After every app release

- **If `system_prompt.md` changed** in the release, run this **before** your peers update:

  ```powershell
  cd C:\Users\kardo\manim-ai\proxy
  ```

  ```powershell
  node admin.mjs allow-prompt
  ```

  The old approved prompts stay approved, so people on older versions keep working too.
  If you forget this, people on the new version see the error
  *„ismeretlen rendszerprompt (régi vagy módosított app?)”*.

- **If you changed prices or models** in `engine/manim_agent/config.py`, copy the same numbers into
  `PRICES` at the top of [src/index.js](src/index.js) and run `npm run deploy`. Otherwise the
  Worker refuses the new model or records the wrong cost.

- **If you changed the Worker's code** (`src/index.js`), run `npm run deploy`.

---

## 14. Troubleshooting

**"running scripts is disabled on this system" when running `npx` or `npm`**
Windows PowerShell blocks `.ps1` scripts by default. Either type `npx.cmd` instead of `npx` (and
`npm.cmd` instead of `npm`), or allow scripts for your user once:

```powershell
Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
```

**`npm run db:init` or `admin.mjs` says it can't find the database**
The `database_id` in `wrangler.toml` is still the zeros, or was pasted wrong. Repeat
[step 5](#5-create-the-database). To see your databases and their ids:

```powershell
npx wrangler d1 list
```

**`admin.mjs` says you are not logged in, or asks you to log in**
Run `npx wrangler login` again.

**The app or the test says „Ez a meghívókód nem érvényes.”**
The code is wrong or incomplete. Codes are case-sensitive and start with `mai_`. Check with
`node admin.mjs list` that the person exists. If in doubt, run `new-code`.

**„A közös kulcs nem működik.”**
The Anthropic key in the Worker is wrong or was deleted in the Console. Make a new key in the
`Manim AI shared` workspace and repeat [step 7](#7-give-the-worker-your-anthropic-key).

**„A közös fiók kerete elfogyott.”**
The workspace hit its monthly spend limit, or the Anthropic account is out of credit. Raise the
limit or top up the balance in the Console.

**„ismeretlen rendszerprompt”**
Run `node admin.mjs allow-prompt` (see [step 13](#13-after-every-app-release)). Make sure your
repository is on the same version that your peers have installed.

**„Ebben a verzióban nincs beállítva a közös szerver…”**
`PROXY_URL` in `src/main.js` is empty in the build that person installed. Do
[step 10](#10-connect-the-app-to-the-worker) and release a new version.

**„Hibás csoportkód.”** when signing up
The group code doesn't match. Check it with the person, or set it again with `set-group-code`.
After 10 wrong tries in a day, that network is blocked from signing up until the next day.

**„Az önálló regisztráció most ki van kapcsolva.”**
No group code is set. Run `node admin.mjs set-group-code …`, or send them a code made by hand.

**„Erről a hálózatról ma már sokan regisztráltak…” / „Ma már túl sokan regisztráltak…”**
A sign-up limit was reached. If it's your colleagues on the school Wi-Fi, raise it:
`node admin.mjs set signups-per-network 30`.

**„A közös keret mára elfogyott.”**
The total limit for everyone was reached (`global-daily` or `global-monthly`). Check
`node admin.mjs usage 7` for who used it, then raise the limit or revoke someone.

**See what the Worker is doing right now**
This shows every request live (press Ctrl+C to stop):

```powershell
npx wrangler tail
```

You can also open the Cloudflare dashboard → **Workers & Pages** → `manim-ai-proxy` → **Logs**.

---

## 15. What is protected and what is not

**Protected:**

- Your Anthropic key never leaves Cloudflare. It is not in the app, so nobody can dig it out.
- Invite codes are stored only as a fingerprint (hash), so even the database doesn't contain them.
- A code works only for Manim AI-shaped requests: only the app's two models, at most 32 000
  output tokens, exactly the app's two tools, and only the approved system prompt. All other
  Anthropic features (other endpoints, web search, file uploads and so on) are closed.
- Every person has a daily and a monthly limit, and you can switch anyone off at once.
- Self sign-up needs the group code, is limited per network and per day, and a wrong code is
  blocked after 10 tries a day. Network addresses are stored only as a fingerprint.
- The total limit (`global-daily`, `global-monthly`) caps all users together, including any
  strangers who got hold of the group code.
- On top of all this, the workspace spend limit caps the total bill.

**Not fully protected:**

- A determined peer could write requests by hand that look exactly like the app's, using their
  own code. That spends only **their own** limit and shows up under their name in
  `node admin.mjs usage`. No free setup can rule this out completely.
- Anyone who knows the group code can sign up under any name. You only notice them in `list`
  (or in the Discord message), and a revoked stranger can sign up again until you change the
  group code. Their spending stays within the default limits and the total limit.
- If a request is stopped halfway (the Stop button), part of its cost may not be recorded.
  Anthropic still charges for it, so `list` can show slightly less than the Console's Usage page.

---

## 16. Testing on your own computer (optional)

Only needed if you change the Worker's code and want to try it before deploying.

1. Create a local copy of the database and a test user:

   ```powershell
   npm run db:init:local
   ```

   ```powershell
   node admin.mjs allow-prompt --local
   ```

   ```powershell
   node admin.mjs add "Teszt" --local
   ```

2. Create a file called `.dev.vars` in this folder with your key in it. Git ignores this file, so
   it won't be committed.

   ```
   ANTHROPIC_KEY=sk-ant-...
   ```

   To test without spending money, you can also point the Worker at a fake Anthropic server by
   adding a line such as `UPSTREAM=http://127.0.0.1:9000`.

3. Start the local Worker. It runs at `http://127.0.0.1:8787`.

   ```powershell
   npm run dev
   ```

4. To point a dev build of the app at it, set `PROXY_URL = 'http://127.0.0.1:8787'` in
   `src/main.js` for the test. Put your real URL back afterwards.
