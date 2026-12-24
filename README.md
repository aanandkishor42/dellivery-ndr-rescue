# Dellivery NDR Rescue

Pilot system to rescue failed COD shipments for Dellivery. P3 adds the conversation agent core (code-owned state machine, PII-masked Gemini JSON output, validation, confirmation, per-turn usage). No TMS writes yet (P4).

## Stack

- Node + TypeScript + Fastify + Zod
- Postgres (Neon free tier) via `pg`, SQL migrations in `migrations/`
- Vitest for tests (no real database needed for unit tests)
- Dockerless deployment on Render free web service

## Setup on Windows (PowerShell, no Docker)

```powershell
npm install
Copy-Item .env.example .env   # then fill in your real values locally; .env is gitignored
npm run migrate               # requires DATABASE_URL
npm test
npm run build
npm run dev
```

Health check: `GET http://localhost:3000/healthz` (checks DB; returns 503 if DB is down).

> Never commit `.env`. Never print `.env` contents in chat, logs, or commits.

## Environment variables (names only, no values)

- `PORT`
- `NODE_ENV`
- `DATABASE_URL`
- `TMS_BASE_URL`
- `TMS_RATE_LIMIT_PER_MIN`
- `TMS_KEY_ENCRYPTION_SECRET` (required, 32+ characters; set in `render.yaml` as `sync: false`)
- `OPT_OUT_HASH_SECRET` (required, 32+ characters; used for durable opt-out hashing)
- `EVAL_HOOKS_ENABLED`
- `LLM_PROVIDER` (`gemini`)
- `LLM_MODEL` (primary model name, from your environment; no hard-coded default)
- `LLM_FALLBACK_MODEL` (fallback model name, from your environment; no hard-coded default)
- `GEMINI_API_KEY` (required only for live LLM calls / replay; not required by `npm run migrate` or `npm test`)
- `LOG_LEVEL`
- `REMINDER_DELAY_MINUTES_DEFAULT`
- `REMINDER_DELAY_SECONDS_OVERRIDE` (optional, test override)
- `NDR_POLL_TENANT_API_KEY` (optional, P4 poller; never commit a real value)
- `NDR_POLL_INTERVAL_SECONDS`
- `NDR_WEBHOOK_SECRET` (optional; required for `/api/ndr/webhook`)
- `OPS_USERNAME` (optional; P6 ops console enablement)
- `OPS_PASSWORD` (optional; P6 ops console enablement)
- `OPS_SESSION_SECRET` (optional, 32+ chars; P6 ops console enablement)
- `LLM_PRICE_INPUT_PER_M` (optional, INR per million input tokens for ops metrics)
- `LLM_PRICE_OUTPUT_PER_M` (optional, INR per million output tokens for ops metrics)

See `.env.example` for placeholder structure only.

P6 ops console is enabled only when `OPS_USERNAME`, `OPS_PASSWORD`, and `OPS_SESSION_SECRET` are all set. If any are missing, `/ops` and `/api/ops/*` return 404 and the server still starts normally. Never commit real credential values.

## P6 Ops console and customer chat demo

- **Ops console (`/ops`)**: open `http://localhost:3000/ops` (or the deployed URL `/ops`). Login uses `OPS_USERNAME` / `OPS_PASSWORD`; the server sets a signed httpOnly session cookie using `OPS_SESSION_SECRET`. When those env vars are not all set, `/ops` and `/api/ops/*` return 404 and the server still starts.
- **Customer chat demo (`/chat`)**: open `http://localhost:3000/chat` (or `/chat` on the deployed URL). Click "Create demo session" to create a sandbox TMS tenant on the server (the TMS API key stays server-side and is never sent to the browser), pick an open NDR by reason code/language, then chat. The browser calls `/api/chat/*` endpoints which reuse the same agent/writeback code as the eval endpoints.
- **Contact rate note**: contact rate within 30 minutes is the share of conversations whose `created_at` is within 30 minutes after NDR `attempted_at` (median `attempted_at` → `created_at` delay is also reported); sandbox NDRs have historical `attempted_at` dates, so the rate looks low on demo data.
- **Build/deploy**: `npm run build` builds the server and the `web/` Vite app into `web/dist`; Fastify serves `web/dist` in the same Render service. `render.yaml` build command installs/builds `web/` too.

## Eval hook endpoints

Enabled only when `EVAL_HOOKS_ENABLED=true`; otherwise both paths return 404.

### `POST /api/eval/conversations`
Body: `{"awb": "...", "tms_api_key": "..."}`  
Response: `{"conversation_id": "...", "messages": [{"text": "..."}]}`

Reads `GET /v1/ndr?awb=...` from TMS using the request's `tms_api_key`, creates a **fresh** conversation every call (no reuse), persists it in Postgres, and returns a templated opening message chosen from the real `reason_code` and `customer.preferred_language` (`en`, `hi`, `hinglish`, `ta`).

### `POST /api/eval/conversations/{id}/messages`
Body: `{"text": "..."}`  
Response: `{"messages": [{"text": "..."}]}`

Runs one turn of the P3 conversation agent and returns a safe reply in the customer's language/script. Code (not the LLM) owns the state machine and validates dates/slots/pincodes before asking the customer to confirm; only after confirmation does the state become `ready_to_write`. City and existing address default from the shipment's NDR record on file, and the agent asks only for genuinely missing/invalid address fields, once each, then hands over rather than repeating a question. A rejected pincode allows up to two further correction attempts (persisted as `pincode_retries`) before any handover. Persists agent state, extracted fields, `asked_for`, and per-turn model name/token usage.

## P4 (safe write-backs, timeline, one reminder)

P4 turns `ready_to_write` outcomes (and opt-out) into safe, idempotent TMS write-backs.

- **Actions ledger** (`actions_ledger`, extended by `migrations/006_p4_writeback.sql`): one row per logical action per conversation (`conversation_id`, `action_type`) with a deterministic idempotency key derived from `(conversation_id, action_type, normalised payload)`, status (`pending|succeeded|failed|unknown`), masked TMS response summary, and timestamps. The row is inserted **before** calling TMS. A second request for the same action type is answered from the ledger and never sent to TMS again (ledger prevents double reschedules even if a different key/payload would reschedule on TMS).
- **Write-backs** (only from `ready_to_write` / opt-out): reattempt -> `POST /v1/shipments/{awb}/reattempt {date,slot,note}`; address -> `POST /address {line1,landmark,city,pincode}`; prepaid -> `POST /payment-mode {mode:"prepaid"}` (reply includes TMS `payment_link`, factual); RTO -> `POST /rto {reason}` (fixed enum); opt-out -> `POST /opt-out` ONLY (never RTO). Reattempt date is re-validated in IST at write time (today..+3, not Sunday). Every write sends `Idempotency-Key` and uses the conversation's decrypted TMS key only inside the TMS call path.
- **Ambiguity handling**: on timeout/5xx/lost response, do read-after-write verification (`GET /v1/shipments/{awb}`) before any retry decision. Ledger becomes `succeeded`, `failed`, or `unknown`. If still unknown, the customer is told honestly the request is noted and the team will confirm; the conversation is flagged for human takeover; no success is claimed.
- **Closed/resolved**: after a successful write the conversation is marked `resolved` (terminal). Later messages get a polite "already handled" reply and never trigger a second write. Per-conversation in-process lock/queue prevents concurrent double writes; ledger + DB state keep restarts safe.
- **Timeline** (`event_timeline`): append-only per-shipment events (`ndr_received`, `conversation_started`, `customer_message`, `agent_message`, `state_transition`, `tms_call` masked, `writeback_result`, `takeover`, `reminder_sent`, `closure`). No plaintext PII or keys.
- **One reminder**: if the customer has not replied after a configurable delay (default 30 minutes; per-brand config; `REMINDER_DELAY_SECONDS_OVERRIDE` for tests), send exactly one reminder in the customer's language, persisted in `reminders` (`FOR UPDATE SKIP LOCKED` worker). After the reminder, no further messages and the case is marked for ops follow-up. Eval endpoints never wait for a reminder.
- **NDR ingestion**: optional polling job using `NDR_POLL_TENANT_API_KEY` (env) plus `POST /api/ndr/webhook` for `ndr.created`; both deduped by NDR event id. Webhook returns 503 when ingestion key is not configured.

### P4 local run / verification (Windows PowerShell)

```powershell
npm test
npm run build
# optional chaos proof (no DB, no .env secrets, no GEMINI_API_KEY needed)
npx tsx scripts/chaos.ts
```

`scripts/chaos.ts` runs concurrent write attempts against the fake TMS with random 500s/429s and dropped-after-success responses and proves no shipment gets two reschedules.

To replay the labelled sample set against the live LLM (run this yourself; it spends quota):
```powershell
npx tsx scripts/replay-samples.ts --limit 20 --delay-ms 200
npx tsx scripts/replay-samples.ts --id CONV001 --verbose
npx tsx scripts/replay-samples.ts --offset 20 --limit 20 --delay-ms 200
```
`--quiet` is the default (hides per-turn `[llm]` log lines); `--verbose` prints PII-masked customer text, extracted fields, state before/after, validator rejection, and masked reply for each turn. `--offset N` starts at sample index N. `gold=no_reply` is scored correct for zero agent turns or exactly one allowed reminder.

Errors are JSON: bad body = 400, unknown conversation = 404, TMS 401/404 = matching 4xx, TMS down = 502. No keys or stack traces are returned.

### API key handling
The request `tms_api_key` is encrypted at rest per conversation with **AES-256-GCM** and a fresh random 12-byte IV per record (`v1:<iv>:<tag>:<ciphertext>`), using a 32-byte key derived via SHA-256 from `TMS_KEY_ENCRYPTION_SECRET` (32+ characters). Postgres stores only the ciphertext in `conversations.tms_key_encrypted` plus a one-way SHA-256 hash (`tenant_key`) for tenant scoping. The key is **never stored or logged in plain text**, and ciphertext/keys/secrets are masked in error output.

`loadConversationTmsKey` decrypts the key for a conversation and is intended for use **only inside the TMS call path** (later write-backs, reminders). This ensures `/api/eval/conversations/{id}/messages`, which receives only `{"text"}`, can still call TMS on behalf of the tenant. See `ARCHITECTURE.md` for design details.

## Dockerless deploy on Render (free tier) + Neon Postgres

1. Create a Neon Postgres database and copy its connection string.
2. In Render, create a **Web Service** from this repo (Node runtime, free plan). `render.yaml` is included; alternatively set:
   - Build command: `npm install && npm run build`
   - Start command: `npm run migrate && npm run start`
   - Health check path: `/healthz`
3. Set environment variables in Render dashboard (names listed above). Set `EVAL_HOOKS_ENABLED=true` for eval testing; leave false otherwise.
4. Deploy. Keep `/healthz` public so Render's health check and uptime monitors can hit it.

### Free-tier keep-alive note
Render free web services spin down after inactivity. Keep the service alive until 31 Jan by pinging `/healthz` from an external cron/UptimeRobot/Pingcron every ~10-15 minutes (or upgrade to a paid plan). Do not put secrets in the URL.

## Tests and checks

```powershell
npm test
npm run build
```

Tests use an in-memory repository and a fault-injecting fake TMS; no Postgres required.

To verify DB connectivity yourself (AI will not run this or read `.env`):
```powershell
node -e "require('dotenv').config(); const {Client}=require('pg'); const c=new Client({connectionString:process.env.DATABASE_URL}); c.connect().then(()=>c.query('select 1')).then(()=>{console.log('db ok'); return c.end();}).catch(e=>{console.error('db failed'); process.exit(1);})"
```

## Docs
- `docs/requirements-log.md`
- `docs/tms-notes.md`
- `docs/AI_USAGE.md`
- `ARCHITECTURE.md`
