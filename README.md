# Dellivery NDR Rescue Agent

- AI agent that rescues failed COD deliveries (NDR) by chatting with the customer, collecting the right info, confirming, then writing the outcome back to the TMS.
- Supports 5 NDR reason codes (`CUSTOMER_NOT_REACHABLE`, `ADDRESS_ISSUE`, `FUTURE_DELIVERY_REQUESTED`, `CUSTOMER_REFUSED`, `COD_NOT_READY`) in 4 languages (`en`, `hi` Devanagari, `hinglish` Roman, `ta` Tamil).
- Safety-first: no refunds/discounts/compensation promises, no RTO on STOP (opt-out uses `/opt-out` only), PII masked before LLM/logs, idempotent TMS write-backs with a ledger gate.
- Includes a customer chat demo (`/chat`) and an ops console (`/ops`) for monitoring/takeover; backend is Fastify + Postgres (Neon) + Gemini (structured JSON output).
- Eval hooks are gated behind `EVAL_HOOKS_ENABLED` and are disabled in normal runs.

## Live deployment

- Live URL: https://dellivery-ndr-rescue-tgne.onrender.com
- Health: `GET /healthz`
- Customer demo: `GET /chat` (server creates a sandbox TMS tenant; the TMS key never reaches the browser)
- Ops console: `GET /ops` (enabled only when ops env vars are set)

**Exact eval endpoints (enabled only when `EVAL_HOOKS_ENABLED=true`; otherwise 404):**
- `POST /api/eval/conversations` — body `{ "awb": "<awb>", "tms_api_key": "<tms sandbox key>" }`. Looks up the NDR in TMS, creates a conversation, returns the opening message (or an opted-out record).

**TMS write-back action/tool names (idempotent, ledger-gated):** `reattempt`, `address_update`, `prepaid` (switch to prepaid), `rto` (confirm RTO — used only for confirmed return/refused/not-ordered flows, **never** for STOP), `opt_out` (legal STOP path). The LLM returns structured JSON only (`detected_language`, `intent`, `extracted`, `abuse`, `reply_text`); it does not call TMS directly.

## Local setup (Windows PowerShell)

1. **Prereqs:** Node.js 20–24, npm, a Postgres database (Neon recommended), a TMS sandbox API key, a Gemini API key.
2. **Clone / open the repo** and install dependencies:
   ```powershell
   npm install
   npm --prefix web install
   ```
3. **Create a Neon Postgres database** (or any Postgres). Copy the connection string (include `sslmode=require` for Neon).
4. **Create `.env`** from the example (do not commit `.env`):
   ```powershell
   Copy-Item .env.example .env
   ```
   Fill in the values (names only documented below; never commit secrets).
5. **Set required env vars** in `.env`: `DATABASE_URL`, `TMS_KEY_ENCRYPTION_SECRET` (>= 32 chars), `OPT_OUT_HASH_SECRET` (>= 32 chars), and for LLM runs `GEMINI_API_KEY` + `LLM_MODEL` (and optionally `LLM_FALLBACK_MODEL`). Set `EVAL_HOOKS_ENABLED=true` only for local eval/testing.
6. **Run migrations:**
   ```powershell
   npm run migrate
   ```
7. **Build and start:**
   ```powershell
   npm run build
   npm start
   ```
   Or for dev (server watch): `npm run dev` (serves API; build the web with `npm run build:web` if you need the UI).
8. **TMS sandbox key:** create/use a sandbox tenant key from the TMS sandbox (`TMS_BASE_URL` default points to the provided sandbox). The key is passed per request (eval/chat demo) and stored encrypted at rest per conversation; never log it.

## `.env.example` (variable names)

| Name | Purpose |
|---|---|
| `PORT` | HTTP port (default 3000). |
| `NODE_ENV` | `development` / `test` / `production`. |
| `DATABASE_URL` | Postgres connection string (Neon in prod). Required. |
| `TMS_BASE_URL` | TMS sandbox/base URL. |
| `TMS_RATE_LIMIT_PER_MIN` | Max TMS calls/min (client-side limiter). |
| `TMS_KEY_ENCRYPTION_SECRET` | AES-256-GCM key material for encrypting per-conversation TMS keys (>= 32 chars). Required. |
| `OPT_OUT_HASH_SECRET` | HMAC secret for durable opt-out phone hashing (>= 32 chars). Required. |
| `EVAL_HOOKS_ENABLED` | `true` enables `/api/eval/*` (404 when not `true`). |
| `LLM_PROVIDER` | LLM provider name (default `gemini`). |
| `LLM_MODEL` | Primary model name (from env, not hard-coded). |
| `LLM_FALLBACK_MODEL` | Fallback model name. |
| `GEMINI_API_KEY` | Gemini API key (never logged). |
| `LOG_LEVEL` | `debug`/`info`/`warn`/`error`. |
| `REMINDER_DELAY_MINUTES_DEFAULT` | Reminder delay (minutes). |
| `REMINDER_DELAY_SECONDS_OVERRIDE` | Optional test override (seconds). |
| `NDR_POLL_TENANT_API_KEY` | Optional: enables NDR poller for this tenant (server-side only). |
| `NDR_POLL_INTERVAL_SECONDS` | Poll interval. |
| `NDR_WEBHOOK_SECRET` | Shared secret for `POST /api/ndr/webhook` (`x-ndr-webhook-secret`); endpoint refuses when unset. |
| `OPS_USERNAME` / `OPS_PASSWORD` / `OPS_SESSION_SECRET` | Enable `/ops` + `/api/ops/*` (all three required; `OPS_SESSION_SECRET` >= 32 chars). |
| `LLM_PRICE_INPUT_PER_M` / `LLM_PRICE_OUTPUT_PER_M` | Optional INR per-million-token pricing for ops/replay cost metrics. |

## Commands

```powershell
npm run build          # tsc (server) + vite build (web)
npm test               # vitest run (unit/contract/route/PGlite integration)
npm run migrate        # apply SQL migrations in order
npm run migrate:down   # show rollback guidance (migrations are additive; no automatic down)
npm run dev            # tsx watch src/server.ts
npm start              # node dist/server.js (after build)

# Replay (does real LLM calls when configured; writes report only with --report)
npx tsx scripts/replay-samples.ts --limit 20
npx tsx scripts/replay-samples.ts --report

# Chaos harness (local, in-memory; simulates TMS failures/restarts/idempotency)
npx tsx scripts/chaos.ts
```

## Test logins / demo

- Ops console: open `/ops` → username `ops`, password `<set in the submission form note>`. (Only works when `OPS_USERNAME`/`OPS_PASSWORD`/`OPS_SESSION_SECRET` are configured; otherwise `/ops` and `/api/ops/*` return 404.)
- Customer demo: open `/chat` → “Start demo session” creates a sandbox tenant server-side and lists NDRs; open an NDR to chat. No TMS key is exposed to the browser.

## Feature status

| ID | Feature | Status | Notes |
|---|---|---:|---|
| M1 | NDR ingestion (poller + webhook) | partial | Webhook `POST /api/ndr/webhook` (shared-secret auth, dedup by NDR id, skips opted-out). Poller runs when `NDR_POLL_TENANT_API_KEY` is set. Not wired to a real production NDR feed beyond the sandbox/TMS list. |
| M2 | Conversation agent (5 reason codes, 4 languages) | done | State machine + Gemini structured JSON (`detected_language/intent/extracted/abuse/reply_text`), rule guards (STOP/abuse/off-topic/no-promise), confirmation before write, address-on-file confirmation. |
| M3 | TMS write-back (idempotent) | done | Deterministic idempotency key per (conversation, action, normalized payload); ledger row inserted before call; ambiguous/5xx -> read-after-write verify; STOP uses `/opt-out` only (never RTO). |
| M4 | Persistence / audit | done | Postgres migrations, conversations/messages/state/agent_turns, actions ledger, event timeline, reminders, opt-outs, tms_call_logs. |
| M5 | Ops console | partial | Login, list/filter, detail timeline, takeover/pause, human reply, handback, metrics. No real-time SSE (UI polling/manual refresh); no per-brand config UI. |
| M6 | Deploy | partial | Render deploy + `/healthz`. Free tier cold starts possible. |
| G1 | Eval harness/report | partial | `scripts/replay-samples.ts` replays `docs/source/sample_conversations.jsonl`; `--report` writes `docs/eval-report.md` (not committed here; generate with the command). |
| G2 | Safety/PII | done | PII masked before LLM prompt/logging; no raw phone stored (HMAC hash in opt-out registry); ops detail masks street address by field name and masks phones; STOP never triggers RTO; no refund/discount promises. |
| Bonus | Reminders | done | One reminder per conversation, claimed/locked, rechecked before send, marks ops follow-up; cancelled on resolve/opt-out/handover. |
| Bonus | Chaos harness | partial | Local in-memory harness (`scripts/chaos.ts`) for timeout/idempotency/restart cases; not a production fault-injection system. |
| Bonus | Per-brand config | not done | `brand_configs` table exists (migration) but no runtime per-brand config wiring/UI. |
| Bonus | Real WhatsApp / voice | not done | Web chat demo only; no WhatsApp/voice integration. |

## Known limitations (honest)

- **Contact rate metric:** uses `attempted_at` only where present; denominator is conversations in range, so missing `attempted_at` cannot count as within-30-min. The sandbox NDR dates are historical, so this metric is indicative, not a live SLA clock.
- **In-process locking:** per-conversation lock/queue is in-process only (single instance). It prevents double-write races within one process but not across multiple instances.
- **Free-tier limits:** Render free tier can cold-start; Gemini free quota/rate limits can cause fallbacks/handover.
- **No real WhatsApp / voice:** demo is web chat (`/chat`); no WhatsApp Business API, no voice calls.
- **Per-brand config not done:** schema exists, but behavior is not driven by per-brand runtime config/UI.
- **Replay scoring:** action/outcome-focused; it scores final action, not wording. The replay uses clean scripted customers; hidden/adversarial tests may be harder.

## AI usage

See [docs/AI_USAGE.md](docs/AI_USAGE.md) for the honest log (what AI wrote, what was reviewed, and bugs caught by real-Postgres/PGlite tests and reviews).
