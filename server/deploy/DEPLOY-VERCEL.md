# Forge3D on free hosting (Vercel + Neon)

The old setup was one AWS EC2 box (`18.222.194.21`) running Caddy, `forge3d-proxy`
(accounts + metered AI, `:8787`) and `forge3d-cloud` (landing page, downloads, MCP
connector and desktop relay, `:8788`), with accounts in a JSON file on that disk.
This moves everything that can run serverless to free plans, with no server to keep up.

| Part | Before | Now | Cost |
|---|---|---|---|
| Desktop app (.dmg / .exe) | GitHub Releases (CI) | unchanged | $0 |
| Landing page, /about, /guide, /storage, legal pages | `forge3d-cloud` on EC2 | Vercel static files (`server/cloud-mcp/public`) | $0 (Hobby) |
| `/download/mac`, `/download/windows`, `.mcpb` | `forge3d-cloud` | Vercel function `api/cloud.js` → newest GitHub release asset | $0 |
| Accounts, free 5,000-token AI tier, trials (`/f3d-api/*`) | `forge3d-proxy` + `data.json` | Vercel function `api/f3d.js` + **Neon Postgres** | $0 (Hobby + Neon Free) |
| Claude MCP connector, headless designs (`/mcp`) | `forge3d-cloud` | Vercel function `api/cloud.js` | $0 |
| Live-desktop pairing + F3D Storage remote access (`/relay/*`, `/storage/*`) | `forge3d-cloud` (in-memory long-poll) | **off** on Vercel for now (answers "not available") | — |

Nothing in the app changes: it still calls `https://forge3d.design/f3d-api` and
`https://forge3d.design`, so once the domain points at Vercel, installed apps work again.

## Why the relay is off on Vercel

The relay keeps each desktop's queue in memory and holds every desktop poll open
for 25 s. On serverless, requests land on different instances (the queue isn't
shared) and a held poll is billed for the whole time it waits; one desktop polling
all day would use about 720 instance-hours a month, past the Hobby allowance of
360 GB-hrs of provisioned memory. The relay paths answer 401/403 (which makes the
desktop app stop polling instead of retrying every 2 s) or 503 for one-off calls.
Set `FORGE3D_RELAY=on` only on a long-lived host. A free option to port it to
later is Cloudflare Durable Objects, which the Workers Free plan includes.

## Paid plans stay off

Vercel's terms (section 4) say a Hobby plan is only for "personal or non-commercial use", so leave `STRIPE_SECRET_KEY`,
`STRIPE_PRICE_ID` and `STRIPE_STORAGE_PRICE_ID` **unset**. With them unset the
billing endpoints already answer "not configured" and everyone gets the free tier
(plus the one-per-device 7-day trial). Charging money again means moving the
project to a paid plan first.

## Environment variables (Vercel → Project → Settings → Environment Variables)

Required:
- `DATABASE_URL` — Neon connection string (pooled). Tables are created on first request.
- `JWT_SECRET` — long random string (`openssl rand -hex 48`). Changing it signs everyone out.
- `FORGE3D_API_TOKEN` — bearer token for `/mcp`. Without it `/mcp` refuses everyone on Vercel.
- `FORGE3D_PUBLIC_URL` — `https://forge3d.design` (or the `*.vercel.app` URL until DNS moves).
- At least one AI key for the free tier: `GLM_KEY`, `GROQ_KEY`, `GEMINI_KEY`, `MISTRAL_KEY` or `OPENROUTER_KEY`.

Optional: `HF_TOKEN` (vision + text-to-3D), `ANTHROPIC_KEY`, `FREE_TOKENS`, `RATE_PER_MIN`,
`HEADROOM_URL_<PROVIDER>` (see `server/cloud-api/HEADROOM.md`).

Never commit any of these; `.env*` is gitignored.

## Deploy

1. Neon: create a database (a new free project, or a branch of an existing one) and copy its pooled connection string.
2. Vercel: **Add New → Project → Import** `RewardGuard/Forge3D`. `vercel.json` sets everything
   (no framework, install skips the Electron binary, static output `server/cloud-mcp/public`).
3. Add the environment variables above, then **Deploy**.
4. Check the `*.vercel.app` URL: `/` shows the landing page, `/health` and `/f3d-api/health`
   return `{"ok":true…}`, `/mcp` returns 401 without the token.
5. Domain: add `forge3d.design` to the project, then at the registrar replace the A record
   (`18.222.194.21`) with the records Vercel shows. Keep any mail records.

## Limits to know (Hobby, per month)

1,000,000 function invocations, 4 h Active CPU, 360 GB-hrs provisioned memory, 100 GB
fast data transfer; a Hobby team that goes over can be paused. Functions here may run up
to 300 s (the Hobby maximum). Neon Free: 1 GB storage per project, 100 CU-hours per
project, compute sleeps after 5 minutes idle (the first request after that is slower).

Usage reservations (`inflight`) and the per-IP rate limit are per instance, so under
heavy concurrency the free cap can be exceeded by a few calls; the token count itself
is atomic in Postgres.

## Tests

```bash
node server/cloud-api/test.mjs                 # file-store mode (original box setup)
npm i --no-save @electric-sql/pglite
node server/cloud-api/pg-test.mjs              # Postgres mode, two instances sharing one DB
node server/cloud-mcp/smoke.mjs                # MCP connector + relay (long-lived mode)
```

Sources: [Vercel function duration limits](https://vercel.com/docs/functions/configuring-functions/duration),
[Vercel fair use guidelines](https://vercel.com/docs/limits/fair-use-guidelines),
[Vercel terms](https://vercel.com/terms),
[Neon Free plan](https://neon.com/docs/introduction/free-plan),
[Cloudflare Durable Objects pricing](https://developers.cloudflare.com/durable-objects/platform/pricing).
