# Deployment guide (preparation only)

Nothing here has been deployed or run against a real database. The hosting platform is **not
documented in this repository**: the git history mentions Railway builds ("Pin Node engine … for
consistent Railway builds", "Fix backend deploy crash"), but there is no platform config file, so
treat that as an inference and confirm it. The steps below are platform-neutral.

## Shape of the deployment

Two services from this monorepo, plus PostgreSQL:

| Service | Install / build | Start | Notes |
|---|---|---|---|
| backend (`apps/backend`) | `bun install` (runs `prisma generate`, no DB needed) | `bun run start` (sets `NODE_ENV=production`) | Express on `$PORT`. Run **one instance** (see "Instance-specific state"). |
| frontend (`apps/frontend`) | `bun install` | `bun run start` (bundles at boot) **or** build `bun run build` and host `dist/` as static files | Needs an SPA fallback to `index.html` for `/interview/:id` and `/result/:id`. `bun run start` already does this. |
| PostgreSQL | n/a | n/a | Postgres 12 or newer (the migrations add enum values). |

## Environment variables

### Backend (runtime)

| Variable | Required | Notes |
|---|---|---|
| `DATABASE_URL` | yes | PostgreSQL URL. For `migrate:deploy` use a direct (non-pooled) connection if your host offers both; migrations through a transaction-mode pooler are untested. |
| `INTERVIEW_TOKEN_SECRET` | yes | ≥ 32 random characters (`openssl rand -base64 48`). Without it `pre-interview` and every token route return 503. Rotating it invalidates every issued link. |
| `OPENAI_KEY` | yes | Used for the Realtime interview, the evaluation and hang-ups. Must belong to a paid account with Realtime access. |
| `ALLOWED_ORIGINS` | yes in production | Exact frontend origin(s), comma-separated, e.g. `https://app.example.com` (scheme + host, no path, no trailing slash). In production with this unset, **no browser origin is allowed**. |
| `TRUST_PROXY` | yes behind a proxy | Number of proxy hops in front of the app (commonly `1`). If wrong or unset, every user shares the proxy's IP in the rate limiter. Verify with the steps below. |
| `NODE_ENV` | set by `bun run start` | Must be `production`. Set it explicitly too if your host runs `bun index.ts` directly. |
| `PORT` | platform-provided | Defaults to 3001. |
| `OPENAI_REALTIME_MODEL` | optional | Model for the voice interview (the Realtime call). **Default `gpt-realtime`**, unchanged from before this setting existed. Unset or empty means the default. An invalid value (not a plain model ID) stops the server at startup. |
| `OPENAI_TRANSCRIPTION_MODEL` | optional | Model that transcribes the candidate's speech inside the Realtime session. **Default `gpt-4o-mini-transcribe`**, unchanged. Same rules as above. |
| `OPENAI_EVAL_MODEL` | optional | Evaluation model. Default `gpt-6.1-sol`. |
| `GITHUB_TOKEN` | optional | Raises GitHub's anonymous 60 requests/hour limit. |
| `GITHUB_TIMEOUT_MS` | optional | Default 8000 (clamped 1000–30000). |
| `RATE_LIMIT_*` | optional | See the backend README. In-memory, per instance. |
| `GITHUB_API_URL` | **do not set** | Test hook that redirects GitHub calls. |

The two Realtime model settings only choose the IDs; they do not make a replacement model compatible. OpenAI has
announced shutdown dates for the defaults (`gpt-realtime`: Jan 20, 2027; `gpt-4o-mini-transcribe`: Feb 26, 2027),
and the replacements must be proven in a staging interview before being set in production. The server prints the
models it is using at startup (`Models: realtime=… transcription=…`) so you can confirm what is live.

### Frontend (build time for `build`, boot time for `start`)

| Variable | Required | Notes |
|---|---|---|
| `BUN_PUBLIC_BACKEND_URL` | yes | The backend's public `https://` URL. It is **baked into the JavaScript bundle**. Changing it needs a rebuild/restart. Production builds and starts refuse to run if it is unset or points at localhost. |
| `NODE_ENV=production` | for `start` | Set by `bun run start`. |

Only `BUN_PUBLIC_*` variables reach the browser. No server secret has a `BUN_PUBLIC_` prefix, and the
built bundle was scanned: no credentials, no server variable names.

### Purge job

Only `DATABASE_URL`.

### Consistency rules

- `ALLOWED_ORIGINS` (backend) must equal the frontend's public origin.
- `BUN_PUBLIC_BACKEND_URL` (frontend) must be the backend's public URL.
- Remove leftovers from old setups: `VITE_DEEPGRAM_API_KEY` in a local backend `.env`, any `GEMINI_API_KEY`,
  `BUN_PUBLIC_DEEPGRAM_API_KEY`. Revoke those keys at the providers.

## Migrations

Six migrations, applied in timestamp order by `prisma migrate deploy`:

| # | Migration | Needed for |
|---|---|---|
| 1 | `20260627051434_init` | tables (fresh databases only) |
| 2 | `20260727080000_add_feedback_and_message_created_at` | `feedback`, `Message.createdAt` |
| 3 | `20261019000000_add_message_item_id` | transcript idempotency + index |
| 4 | `20261019010000_add_evaluation_state` | `Evaluating`/`Failed`, evaluation lease |
| 5 | `20261019020000_add_session_guard` | session cap and cooldown |
| 6 | `20261019030000_add_consent_and_created_at` | consent record, `Interview.createdAt`, retention |

All of 3–6 are additive (new columns with defaults or nullable, new enum values, new indexes). Nothing is
dropped or deleted. There are no down-migrations: rolling the *code* back is safe (older code ignores the
new columns), rolling the schema back is not supported.

**Fresh database:** `bun run migrate:deploy` applies all six.

**Existing database:** run the read-only `bun run migrate:status` first.

- Lists only 3–6 as unapplied: run `migrate:deploy`.
- Fails with **P3005 "database schema is not empty"** (tables exist but Prisma has no history, e.g. the
  database was created with `db push`): baseline the migrations the database already contains, then deploy:
  ```bash
  bunx prisma migrate resolve --applied 20260627051434_init
  bunx prisma migrate resolve --applied 20260727080000_add_feedback_and_message_created_at
  bun run migrate:deploy
  ```
  Only baseline migrations whose columns really exist (the first two). Baselining marks them applied
  without running them.
- Shows anything unexpected: stop and compare before changing anything.

Order: **migrate first, then start the new code.** The new build's `/readyz` reports
`schema_outdated` (503) against an un-migrated database instead of failing on the first user request.

Risks: the `createdAt` backfill is one `UPDATE` over `Interview` joined to `Message`, and the indexes are
created without `CONCURRENTLY`; both are quick at this scale but take brief table locks on a large one.
Interviews that are already older than 30 (by their first message) are deleted by the first
`purge --execute`: always dry-run first. Take a database snapshot/backup before migrating (whether your
host provides one was not verified).

## Operational checks

```bash
BACKEND=https://api.example.com        # your backend
FRONTEND=https://app.example.com       # your frontend origin

# 1. Process is up (no dependencies)
curl -s $BACKEND/healthz               # {"status":"ok"}

# 2. Ready for traffic: database reachable, schema current, token secret + OpenAI key + CORS origin configured.
#    No AI call is made; nothing secret is returned.
curl -s -w ' [%{http_code}]\n' $BACKEND/readyz
#    {"status":"ready","checks":{"database":"ok","config":{...all true}}} [200]
#    database: "unreachable" | "schema_outdated" | "timeout"  -> fix DATABASE_URL / run migrate:deploy
#    config.*: false names the missing setting.

# 3. Migration status (read-only; run from apps/backend with the target DATABASE_URL)
DATABASE_URL=... bun run migrate:status

# 4. CORS: the frontend origin must be echoed, any other origin must get no header
curl -s -i -X OPTIONS $BACKEND/api/v1/pre-interview -H "Origin: $FRONTEND" \
  -H 'Access-Control-Request-Method: POST' -H 'Access-Control-Request-Headers: content-type' | grep -i access-control-allow-origin
curl -s -i -X OPTIONS $BACKEND/api/v1/pre-interview -H 'Origin: https://evil.example' \
  -H 'Access-Control-Request-Method: POST' | grep -ci access-control-allow-origin   # expect 0

# 5. Token secret: without a valid token a protected route answers 401 (503 means the secret is missing)
curl -s -o /dev/null -w '%{http_code}\n' $BACKEND/api/v1/result/00000000-0000-4000-8000-000000000000

# 6. Rate limiting sees real client IPs (TRUST_PROXY): from one machine, hit a limited route repeatedly and
#    confirm the 429 appears for you only, not for a request from another network.

# 7. Frontend -> backend: load $FRONTEND in a browser; the network tab should show requests to your backend URL
#    (not localhost) and no CORS errors. The consent checkbox must gate the "Analyze" button.
```

Behaviour when things are down:

- **Database down:** `/readyz` is 503; API calls return a generic 500 (`internal_error`), nothing internal is leaked.
- **OpenAI down:** session start returns 502/503/504 and refunds the session slot on a definite rejection;
  an evaluation failure is retried after a 90 s lease, at most 3 attempts, then the interview becomes
  `Failed`. Interview data is never modified by a failed attempt.
- **GitHub down or rate limiting:** `pre-interview` returns 503/504/502 with a safe message.
- **Shutdown (SIGTERM, e.g. on redeploy):** `/readyz` flips to 503 `draining`, the server stops accepting
  connections, live interviews on this instance are ended (call hung up, so the candidate sees "connection
  lost"), in-flight evaluations get a few seconds, the database is closed, exit code 0. A 15 s deadline forces
  exit; an evaluation cut off by it is recovered by the lease retry.

### Instance-specific state (run one instance)

- **Rate limits are in memory.** They reset on restart and multiply by the number of instances.
- **Live interview (sideband) sessions live in the process that started them.** A restart or a second
  instance cannot continue them, and "end live session" on candidate deletion only reaches sessions on the
  instance that handles the request.
- Everything else (interviews, transcripts, evaluation state, tokens) lives in PostgreSQL.

## Retention schedule

`bun run purge` (dry run) / `bun run purge --execute` deletes interviews older than 30 days. **Nothing runs
it automatically.** The hosting platform is unconfirmed, so no scheduler configuration is included.

Options, all free in principle (limits unverified): (a) your host's cron/scheduled-job feature running
`bun run purge --execute` inside the backend service, which can use the private database URL; (b) a GitHub
Actions cron job (example in the backend README), which needs a database URL reachable from the internet;
(c) run it by hand monthly.

Authorizing execution safely: (1) run `bun run purge` and read the printed database host/name and count;
(2) confirm the target is the right database and the count is expected; (3) run `--execute` once by hand
and check the log (`deleted N interview(s) and M message(s) …; 0 remain`); (4) only then schedule it, and
check the first scheduled run's log.

## Deployment checklist

1. Decide the platform; provision PostgreSQL (≥ 12). Confirm the host takes backups.
2. Create an OpenAI key on a paid account with Realtime access; revoke old Gemini/Deepgram keys.
3. Generate `INTERVIEW_TOKEN_SECRET`; set all backend variables; set `NODE_ENV=production`.
4. Snapshot the database, run `migrate:status`, then `migrate:deploy` (baseline first if P3005).
5. Deploy the backend (single instance). Check `/healthz`, `/readyz` (200 `ready`).
6. Build/start the frontend with `BUN_PUBLIC_BACKEND_URL` set to the backend URL; set `ALLOWED_ORIGINS` to the
   frontend origin and redeploy the backend if it changed.
7. Run the operational checks above (CORS, token secret, rate-limit IPs, browser load).
8. **Staging live test (billable, needs explicit approval):** one real interview end to end: consent →
   interview → transcript rows appear → finish → evaluation reaches `Done` → "Delete my data".
9. Dry-run the purge; review; authorize `--execute`; schedule; verify the first run.
