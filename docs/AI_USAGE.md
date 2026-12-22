# AI usage log

Running log of what AI generated and what I (developer) reviewed/changed. (Per AGENTS.md rule 6.)

## P0 — Discovery + sandbox exploration (2026-12-22)

**AI-generated (this session):**
- Read and summarized all source docs: `AGENTS.md`, `docs/source/client_brief.md`, `docs/source/kickoff_transcript.md`, `docs/source/README.md`, `docs/source/tms-docs.md`, `docs/source/ndr_events.jsonl`, `docs/source/sample_conversations.jsonl`.
- Extracted real dataset structure with local scripts (reason-code counts, language counts, gold action schemas, sample rows) from the two JSONL files.
- Performed live TMS sandbox exploration against `https://d2fx6o52qv8n2b.cloudfront.net` (created a throwaway sandbox tenant/key, then called NDR list/lookup, shipment, pincode, reattempt, address, payment-mode, rto, opt-out, webhook register, and a rate-limit burst). Recorded real response shapes, error codes, pagination, idempotency behavior, and date-rule validation.
- Drafted `docs/requirements-log.md` (requirements extraction, data findings, contradictions/ambiguities, confirmed decisions, scope, risks).
- Drafted `docs/tms-notes.md` (real sandbox observations).
- Updated `AGENTS.md` reason-code list to match real data per confirmed decision.
- Performed a secret scan; found and redacted an accidentally recorded throwaway sandbox API key/tenant id from `docs/tms-notes.md` before commit.

**Human-reviewed/changed:**
- User confirmed decisions (reason codes, eval fresh lifecycle, payment link in reply, RTO reason enum, STOP must not trigger RTO, reminder default/config, deployment target). These were incorporated into `docs/requirements-log.md` and `AGENTS.md`.
- User should review the extracted requirements/assumptions and the sandbox findings before P1.

**Notes:**
- No application code was written in P0.
- The throwaway sandbox key was used only for exploration and was redacted from docs; it must not be committed.

## P1 — Scaffold + DB schema/migrations + TMS client + tests (2026-12-22)

**AI-generated (this session):**
- Scaffolded Node + TypeScript + Fastify project (`package.json`, `tsconfig.json`, `vitest.config.ts`, `.env.example`, `src/env.ts` Zod validation, `src/app.ts` with `/healthz`, `src/server.ts`).
- Added initial Postgres SQL migration (`migrations/001_init.sql`) covering conversations/messages/state, actions ledger, timeline, opt-outs, reminders, brand config, NDR ingest, TMS call logs; added a small SQL migration runner (`src/db/migrate.ts`) using `pg`.
- Implemented TMS client (`src/tms/`) with: per-key token-bucket rate limiter shared across calls, retry/backoff+jitter for 5xx/timeout/429 with Retry-After support, no 4xx retries, required Idempotency-Key for all writes, read-after-write verification on ambiguous write failures (timeout/5xx/lost response), IST re-attempt date/slot validation, and centralized TMS config/types.
- Implemented central PII masking utility (`src/lib/pii.ts`) and IST time helpers (`src/lib/time.ts`).
- Added fault-injecting fake TMS (`tests/helpers/fakeTms.ts`) and Vitest unit tests for rate limiter, retry helpers, PII masking, IST date rules, and TMS client behavior (no retry on 4xx, 5xx retry, Retry-After honored, write refused without idempotency key, no double reschedule on lost response / 500-after-apply).
- Fixed Windows PowerShell BOM issue in scaffold files that broke Vitest parsing.

**Human-reviewed/changed:**
- User should review TMS client retry/read-after-write logic, migration schema, and env variable names/defaults before P2.
- No DB connection was executed by AI (no .env read/printed). User should run migration/DB checks manually if desired.

**Notes:**
- No real `.env` was created/edited by AI. `.env.example` contains placeholders only.
- Unit tests run without a real database.