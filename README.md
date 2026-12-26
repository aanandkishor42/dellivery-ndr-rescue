# Dellivery NDR Rescue Agent

- AI agent that rescues failed cash-on-delivery (COD) deliveries (NDR = non-delivery report): it chats with the customer, collects the right information, confirms it, and writes the outcome back to the TMS exactly once.
- Handles 5 NDR reason codes (`CUSTOMER_NOT_REACHABLE`, `ADDRESS_ISSUE`, `FUTURE_DELIVERY_REQUESTED`, `CUSTOMER_REFUSED`, `COD_NOT_READY`) in 4 languages (`en`, `hi` Devanagari, `hinglish` Roman, `ta` Tamil script).
- Core design rule: **code owns state and side effects; the LLM only extracts meaning and drafts reply text.** Dates, slots, pincodes, confirmations and every TMS write are decided and validated in code.
- Safety first: no refund/discount/compensation promises, STOP never triggers an RTO (opt-out calls `/opt-out` only), PII is masked before any LLM prompt and in logs, TMS write-backs are idempotent and ledger-gated.
- Includes a customer chat demo (`/chat`) and an ops console (`/ops`) with human takeover and metrics. Stack: Node.js + TypeScript + Fastify, Postgres (Neon), Gemini (structured JSON output), React + Vite.
- Eval hooks (`/api/eval/*`) are gated behind `EVAL_HOOKS_ENABLED`; they are switched on for the live deployment so automated tests can run.

## Live deployment

- Live URL: https://dellivery-ndr-rescue-tgne.onrender.com
- Health: `GET /healthz`
- Customer demo: `GET /chat` (the server creates a sandbox TMS tenant; the TMS key never reaches the browser)
- Ops console: `GET /ops` (enabled only when the ops env vars are set)

**Exact eval endpoints (enabled only when `EVAL_HOOKS_ENABLED=true`; otherwise 404; enabled on the live deployment):**
- `POST /api/eval/conversations` — body `{ "awb": "<awb>", "tms_api_key": "<tms sandbox key>" }` → `{ "conversation_id": "...", "messages": [{ "text": "..." }] }`. Reads that shipment's NDR from the TMS with that key and starts a fresh conversation.
- `POST /api/eval/conversations/{id}/messages` — body `{ "text": "<customer message>" }` → `{ "messages": [{ "text": "..." }] }`. Delivers one customer message and returns the agent's replies after it has finished acting (including any TMS write-back). Returns an empty list when the customer has opted out.

**TMS write-back action names (idempotent, ledger-gated):** `reattempt`, `address_update`, `prepaid` (switch COD to prepaid; the reply includes the TMS payment link), `rto` (used only for confirmed return / refused / not-ordered flows, **never** for STOP), `opt_out` (the legal STOP path). The LLM returns structured JSON only (`detected_language`, `intent`, `extracted`, `abuse`, `reply_text`); it never calls the TMS directly.

## Documents

- [docs/discovery.md](docs/discovery.md): users, today's process, success metrics, scope, risks, week-1 plan
- [ARCHITECTURE.md](ARCHITECTURE.md): diagram, data model, one-rescue sequence, idempotency design, failure handling, trade-offs
- [docs/runbook.md](docs/runbook.md): what to measure in week 1, kill criteria, kill switch, rollback
- [docs/eval-report.md](docs/eval-report.md): results of replaying the 300 sample conversations
- [docs/AI_USAGE.md](docs/AI_USAGE.md): honest log of how AI was used

## Local setup (Windows PowerShell)

1. **Prerequisites:** Node.js 20–24, npm, a Postgres database (Neon recommended), a TMS sandbox API key, a Gemini API key.
2. **Open the repo** and install dependencies:
   ```powershell
   npm install
   npm --prefix web install
   ```
3. **Create a Neon Postgres database** (or any Postgres). Copy the connection string (include `sslmode=require` for Neon).
4. **Create `.env`** from the example (never commit `.env`):
   ```powershell
   Copy-Item .env.example .env
   ```
   Fill in the values (the variable names are documented below).
5. **Set the required variables** in `.env`: `DATABASE_URL`, `TMS_KEY_ENCRYPTION_SECRET` (at least 32 characters), `OPT_OUT_HASH_SECRET` (at least 32 characters), and for LLM runs `GEMINI_API_KEY` + `LLM_MODEL` (optionally `LLM_FALLBACK_MODEL`). Set `EVAL_HOOKS_ENABLED=true` to enable the eval endpoints.
6. **Run the migrations:**
   ```powershell
   npm run migrate
   ```
7. **Build and start:**
   ```powershell
   npm run build
   npm start
   ```
   For development (server watch): `npm run dev`. Build the web app with `npm run build:web` if you need the UI.
8. **TMS sandbox key:** create a sandbox tenant with `POST /v1/sandbox/tenants` on the TMS sandbox (`TMS_BASE_URL` points to it by default). The key is passed per request (eval / chat demo) and stored encrypted per conversation. It is never logged.

## `.env.example` (variable names)

| Name | Purpose |
|---|---|
| `PORT` | HTTP port (default 3000). |
| `NODE_ENV` | `development` / `test` / `production`. |
| `DATABASE_URL` | Postgres connection string (Neon in production). Required. |
| `TMS_BASE_URL` | TMS sandbox / base URL. |
| `TMS_RATE_LIMIT_PER_MIN` | Max TMS calls per minute (client-side limiter). |
| `TMS_KEY_ENCRYPTION_SECRET` | Key material for AES-256-GCM encryption of per-conversation TMS keys (at least 32 characters). Required. |
| `OPT_OUT_HASH_SECRET` | HMAC secret for the durable opt-out registry (at least 32 characters). Required. |
| `EVAL_HOOKS_ENABLED` | `true` enables `/api/eval/*` (404 otherwise). |
| `LLM_PROVIDER` | LLM provider name (default `gemini`). |
| `LLM_MODEL` | Primary model name (from env, never hard-coded). |
| `LLM_FALLBACK_MODEL` | Fallback model name. |
| `GEMINI_API_KEY` | Gemini API key (never logged). |
| `LOG_LEVEL` | `debug` / `info` / `warn` / `error`. |
| `REMINDER_DELAY_MINUTES_DEFAULT` | Reminder delay in minutes. |
| `REMINDER_DELAY_SECONDS_OVERRIDE` | Optional override in seconds (tests only). |
| `NDR_POLL_TENANT_API_KEY` | Optional: enables the NDR poller for this tenant (server side only). |
| `NDR_POLL_INTERVAL_SECONDS` | Poll interval. |
| `NDR_WEBHOOK_SECRET` | Shared secret for `POST /api/ndr/webhook` (header `x-ndr-webhook-secret`); the endpoint refuses requests when unset. |
| `OPS_USERNAME` / `OPS_PASSWORD` / `OPS_SESSION_SECRET` | Enable `/ops` and `/api/ops/*` (all three required; `OPS_SESSION_SECRET` at least 32 characters). Without them these routes return 404. |
| `LLM_PRICE_INPUT_PER_M` / `LLM_PRICE_OUTPUT_PER_M` | Optional price in INR per million input / output tokens, used for the cost metrics in the ops console and the replay report. |

## Commands

```powershell
npm run build          # tsc (server) + vite build (web)
npm test               # vitest run (unit, contract, route, safety and PGlite migration tests)
npm run migrate        # apply SQL migrations in order
npm run migrate:down   # rollback guidance (migrations are additive; no automatic down)
npm run dev            # tsx watch src/server.ts
npm start              # node dist/server.js (after build)

# Replay of the 300 sample conversations (makes real LLM calls)
npx tsx scripts/replay-samples.ts --limit 20
npx tsx scripts/replay-samples.ts --ids CONV014,CONV018 --verbose
npx tsx scripts/replay-samples.ts --today 2026-12-23 --report   # pin "today" (IST) for date validation
npx tsx scripts/replay-samples.ts --report                      # writes docs/eval-report.md

# Chaos harness (local, in-memory; random 500s, 429s and responses dropped after a successful write)
npx tsx scripts/chaos.ts
```

The Postgres integration tests run only when `TEST_DATABASE_URL` points to a disposable database (a Neon branch works well); migrations are also applied on every `npm test` run by an in-process Postgres (PGlite).

## Test logins / demo

- **Ops console:** open `/ops` and sign in with username `ops` and password `Cchkixw8mlPQtIUs429O` (a demo-only password for sandbox data). It works only when `OPS_USERNAME`, `OPS_PASSWORD` and `OPS_SESSION_SECRET` are configured; otherwise `/ops` and `/api/ops/*` return 404.
- **Customer demo:** open `/chat` and click "Create demo session". The server creates a sandbox tenant, lists open NDRs, and you can pick one to chat. No TMS key is exposed to the browser.
- **Try this:** pick a `CUSTOMER_NOT_REACHABLE` NDR, write "tomorrow morning please", then "yes". The shipment gets exactly one reattempt; a second "yes" gets "already handled". Say STOP in another conversation: the customer is opted out and gets no further messages. In `/ops`, take over a conversation and watch the agent stay silent until you hand it back.

## Feature status (mapped to the challenge requirements)

| ID | Requirement | Status | Where / notes |
|---|---|---|---|
| M1 | Discovery note | done | `docs/discovery.md` (users, process, metrics with baselines, scope, risks, week-1 plan) |
| M2 | TMS integration | done | `src/tms/*`: token-bucket limiter (30 per minute), retry with backoff and jitter on 5xx / 429, pagination, an idempotency key on every write, read-after-write verification on lost responses; webhook and polling ingestion deduplicated by NDR id |
| M3 | Conversation agent | done | 5 reason codes, 4 languages and scripts; code-owned state machine; one question at a time; explicit confirmation before any write; one reminder; refusal and abuse closed politely; Sunday requests get a proposal for the next valid day |
| M4 | Write-back and timeline | done | `actions_ledger` (one logical action per conversation and action type, inserted before the TMS call), per-shipment `event_timeline`; STOP calls `/opt-out` only |
| M5 | Ops console | done | `/ops`: live list (5 s refresh) with dropdown filters, conversation view with timeline and TMS actions, takeover / human reply / hand back, metrics. No SSE and no per-brand UI |
| M6 | Safety | done | PII masked before any LLM prompt and in logs; no refund or discount promises; durable STOP registry (HMAC hash, no raw phone); outbound guard blocks confirmation claims unless a write succeeded |
| G1 | Eval harness | done | `scripts/replay-samples.ts` replays the 300 sample conversations; report in `docs/eval-report.md` (accuracy by language and reason code, token cost in INR) |
| G2 | Per-brand config | not done | the `brand_configs` table exists but behaviour is not driven by it |
| Bonus | Pincode serviceability check | done | address writes require a valid, serviceable pincode (`GET /v1/pincodes/{pincode}`) |
| Bonus | Replies in Tamil / Hindi script | done | replies follow the customer's language and script |
| Bonus | Reminders, chaos harness | done | one reminder per conversation (claimed with row locks, re-checked before sending); chaos test: 61 concurrent attempts with random 500s, 429s and dropped responses produce exactly one reschedule |
| Bonus | Voice call, real WhatsApp | not done | web chat only |

## Known limitations (honest)

- **Contact-rate metric:** it is the share of all conversations started within 30 minutes of the NDR `attempted_at`; conversations without that date count as not within 30 minutes. Sandbox NDR dates are historical, so the demo value is indicative, not a live SLA clock.
- **Replay depends on the weekday:** sample customers say "tomorrow" and Sundays are not bookable. The agent proposes the next valid day, but results can vary with the day the replay runs; use `--today` to pin the date. Scoring covers the final action only, not wording, and the sample customers are clean and scripted, so hidden tests may be harder.
- **In-process locking and reminder worker:** safe for a single instance; running several instances would need a database lease or queue.
- **Free-tier limits:** Render free tier cold-starts; the Gemini free quota can force fallbacks (templated replies and handover).
- **No real WhatsApp or voice**, and **no per-brand runtime configuration**.
- **Ops privacy:** the server masks phone numbers, customer names, the street address fields, and any address the agent has recognised, including inside chat messages, the timeline and TMS actions. An address the agent could not recognise stays visible, so the ops team can still help. PII is masked before every LLM prompt and in logs.
- **Address fixes do not book a delivery:** an address update is written to the TMS, but the shipment stays in NDR until a reattempt is scheduled. Asking for a day and slot right after the address update is the next step.

## AI usage

See [docs/AI_USAGE.md](docs/AI_USAGE.md) for the honest log: what AI wrote, what I reviewed, and the bugs that real-Postgres tests, PGlite migration tests and code reviews caught.