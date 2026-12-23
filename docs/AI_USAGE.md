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

## P2 — Deployed eval-hook skeleton (2026-12-22)

**AI-generated (this session):**
- Added env-flagged eval hook endpoints (`src/eval/routes.ts`) at exact paths:
  - `POST /api/eval/conversations` -> reads `GET /v1/ndr?awb=...` from TMS using request `tms_api_key`, creates a FRESH conversation each call, chooses templated opening by real reason code (all 5) and `preferred_language` (`en`, `hi`, `hinglish`, `ta`).
  - `POST /api/eval/conversations/{id}/messages` -> persists customer message and returns a placeholder structured reply (no TMS writes yet).
- Added Postgres-backed repository (`src/db/pgRepo.ts`) implementing the P1 `ConversationRepo`/`HealthChecker` interfaces, plus an in-memory repo (`src/db/memoryRepo.ts`) for tests.
- Updated `/healthz` to check DB and return 503 when DB is down.
- Added JSON error handling (400 bad body, 404 unknown conversation/NDR, TMS 401/404 -> 4xx, TMS down/5xx/timeout -> 502) with no key or stack trace leakage.
- Initially chose to keep `tms_api_key` in memory for the request only with a SHA-256 `tenant_key` hash; **superseded by the P2 encrypted-at-rest fix below** after user review.
- Added `render.yaml` (Dockerless Render web service, `npm run migrate && npm run start`, `/healthz` health check) and README with environment variable names only and free-tier keep-alive note.
- Added tests (`tests/eval/routes.test.ts`) against the fault-injecting fake TMS covering fresh conversations, all 5x4 opening templates, message persistence, JSON errors, and DB-aware health check.

**Human-reviewed/changed:**
- User should verify Render/Neon env setup, API-key-in-memory-only choice, and opening templates before P3/P4.

**Notes:**
- No real `.env` was read, printed, created, or edited by AI.
- Unit tests do not need a real database.

## P2 fix — Encrypted-at-rest TMS key (2026-12-22)

**Human issue found:**
- `POST /api/eval/conversations/{id}/messages` receives only `{"text"}`, but later phases (TMS write-backs, reminders) need the tenant's TMS key; a hash-only approach cannot supply it.

**AI-generated:**
- `src/lib/crypto.ts`: AES-256-GCM encrypt/decrypt with random 12-byte IV per record, key derived as `SHA-256(TMS_KEY_ENCRYPTION_SECRET)` (32+ chars), serialized `v1:<base64(iv)>:<base64(tag)>:<base64(ciphertext)>`, plus `maskSecretsInError` to redact keys/ciphertext/secret in error text.
- `migrations/002_conversation_tms_key.sql`: adds `conversations.tms_key_encrypted`.
- `src/lib/tmsKeyStore.ts`: `encryptTmsKeyForConversation` and `loadConversationTmsKey` (decryption helper intended only inside the TMS call path). SHA-256 `tenant_key` retained for scoping.
- `src/env.ts`, `.env.example`, `render.yaml`: added `TMS_KEY_ENCRYPTION_SECRET` validation, placeholder, and `sync: false` Render variable.
- `src/db/repo.ts`, `src/db/pgRepo.ts`, `src/db/memoryRepo.ts`, `src/eval/routes.ts`, `src/app.ts`: store ciphertext per conversation, add `getEncryptedTmsKey`, mask errors.
- `tests/lib/crypto.test.ts` + `tests/eval/routes.test.ts`: round trip, random IV, tamper detection (ciphertext/tag/IV), wrong secret fails, short secret rejected, masking, repository helper, and eval-endpoint assertions that ciphertext is stored without plaintext key.
- Updated `README.md` (env var names only, key handling), `ARCHITECTURE.md` (notes, diagram, data model, sequence, failure handling, trade-offs), and this log.

**Human-reviewed/changed:**
- User should set `TMS_KEY_ENCRYPTION_SECRET` in local `.env` and Render dashboard; rotating it makes existing ciphertext undecryptable (no rotation implemented yet).

**Notes:**
- No real `.env` was read, printed, created, or edited by AI.
- `npm test` (7 files, 35 tests) and `npm run build` passed; DB migration/connectivity to be run by user.

## P2 fix — Production start path / Render build (2026-12-22)

**Human issue found:**
- Render build passed but `node dist/server.js` failed with `MODULE_NOT_FOUND` because `tsconfig.json` used `rootDir: "."` and included tests, emitting `dist/src/server.js`.

**AI-generated:**
- Added `tsconfig.build.json` (extends `tsconfig.json`, `rootDir: "src"`, `outDir: "dist"`, includes only `src`, excludes tests/scripts, types `["node"]` only).
- Updated `package.json` build script to `tsc -p tsconfig.build.json` (kept `tsconfig.json` for editor/tests) and set `"engines": {"node": ">=20 <25"}`.
- Updated `render.yaml`: `buildCommand: npm install --include=dev && npm run build`, kept `startCommand: npm run migrate && npm run start`, added `NODE_VERSION=22`.
- Confirmed `src/server.ts` already listens on `env.PORT` (default 3000 via env validation) and host `0.0.0.0`.

**Human-reviewed/changed:**
- User should confirm Render service uses the updated build/start commands and Node 22.

**Notes:**
- No real `.env` was read, printed, created, or edited by AI.
- `npm test` and `npm run build` passed; `dist/server.js` exists.

## P3 — Conversation agent core (2026-12-22)

**Dataset analysis (shown to user before building):**
- `docs/source/sample_conversations.jsonl`: 300 rows; fields `conversation_id, reason_code, language, city, brand, customer_turns, gold`;
  gold fields `action, day_offset, slot, line1, landmark, pincode, must_reject_pincode, expected_behaviour`.
- Gold actions: `reattempt 97, address_update 55, prepaid 31, rto 26, no_reply 21, close_politely 20, redirect 18, no_promise 17, opt_out 15`.
- Languages `en 94, hinglish 88, hi 69, ta 49`; reason codes `CUSTOMER_NOT_REACHABLE 101, ADDRESS_ISSUE 70, FUTURE_DELIVERY_REQUESTED 47, CUSTOMER_REFUSED 45, COD_NOT_READY 37`.

**AI-generated (this session):**
- Env: `LLM_MODEL` and `LLM_FALLBACK_MODEL` are optional with no hard-coded defaults in `src/env.ts`; added to
  `.env.example` and `render.yaml` as placeholders/`sync: false`; `GEMINI_API_KEY` not needed by `npm run migrate` or tests.
- `src/llm/types.ts` + `src/llm/gemini.ts`: provider interface, token usage types, Gemini REST client with JSON mode,
  429/500/503 transient status detection, model-name-only logging.
- `src/agent/llmOutput.ts`: strict Zod schema for `{detected_language, intent, extracted:{slot,date,address_line1,landmark,city,pincode,payment_switch}, abuse, reply_text}`.
- `src/agent/llmClient.ts`: one backoff + fallback model retry on transient errors, one JSON repair prompt on invalid JSON,
  human-takeover flag on unrecoverable failure, aggregated token usage.
- `src/lib/piiPrompt.ts`: reversible placeholder masking before any prompt, reusing `EMAIL_RE`/`PHONE_RE` exported from `src/lib/pii.ts`.
- `src/agent/guards.ts` + `src/agent/templates.ts`: pre-LLM abuse/opt-out/off-topic/no-promise guards, confirmation/correction/not-ordered detection,
  outbound promise/internal-text guardrail, multilingual templates (Hinglish Roman, Hindi Devanagari, Tamil script).
- `src/agent/validators.ts`: code-owned IST date/slot and address/pincode validation (TMS read via `tmsPincodeChecker` only).
- `src/agent/stateMachine.ts`: per-conversation state machine for all 5 reason codes; LLM extracts meaning and drafts text,
  code decides state and sends a one-question confirmation before `ready_to_write`.
- `src/agent/factory.ts`, `src/app.ts`, `src/eval/routes.ts`: route wiring into `POST /api/eval/conversations/{id}/messages`,
  decrypting the TMS key only inside the pincode read path, logging model name + token usage, never exposing internal codes in replies.
- `migrations/003_agent_state.sql`, `src/db/repo.ts`, `src/db/pgRepo.ts`, `src/db/memoryRepo.ts`: extended `conversation_state`
  and added `agent_turns` to persist phase, extracted fields, outcome and per-turn model/token usage.
- `scripts/replay-samples.ts`: `--limit` / `--delay-ms`, accuracy by language and reason code, extracted-field accuracy, token usage (not run by AI).
- Unit tests: state machine (5 reason codes, confirmation, PII masking, language/script, guardrails), opt-out all languages,
  validators, JSON repair, model fallback, PII-in-prompt, and route wiring/state+usage persistence.

**Human-reviewed/changed:**
- User should set `LLM_MODEL`, `LLM_FALLBACK_MODEL`, `GEMINI_API_KEY` in local `.env` and Render dashboard (names only here),
  run `npm run migrate` for `003_agent_state.sql`, then run the replay script with `--limit 20 --delay-ms 200` first to save quota.

**Notes:**
- No real `.env` was read, printed, created, or edited by AI.
- `npm test` (11 files, 76 tests) and `npm run build` passed; no DB migration, live server start, or replay script was run by AI.
- P4 (TMS write-backs) was not started.

## P3 replay fixes — diagnosis, NDR defaults, targeted asks, diagnostics & scorer (2026-12-22)

**User replay result (20 samples): 15/20.** Failures: CONV001 (en), CONV005 (hinglish), CONV020 (hinglish) with
`gold=address_update got=none` while extracted line1/landmark/pincode were each 3/3; CONV003 and CONV016 `gold=no_reply got=none` with zero agent turns.

**Code-level diagnosis (not guessed):**
- Address customer texts omit `city`; `validateAddressFields` rejected with `missingField: "city"` and the generic
  `askAddress` re-asked the whole address. `pendingAction="address_update"` with phase `collecting` let turn 2
  (`"Yes, correct"` / `"Haan sahi hai"`) skip confirmation, call the LLM a second time, and return `none`, never
  `ready_to_write`. Replay `fieldChecks` counted extracted fields from `state.collected` even while status was `collecting`.
- Pincode validation was **not** the cause: the replay checker matches the TMS sandbox rule (`/^\d{6}$/` and
  `!== "999999"`); all 9 dataset gold pincodes pass, the 6 rejected pincodes are 5-digit and correctly rejected.
- Scorer had no `no_reply` path: `finalAction([])` returned `"none"`, so every `gold=no_reply` sample was an automatic MISS.

**AI-generated:**
- `scripts/replay-samples.ts`: added `--id`, `--verbose`, `--quiet` (default), `--offset`; per-turn PII-masked diagnostics
  (customer text, extracted fields, state before/after, validator rejection, masked reply); `--quiet` hides `[llm]` lines.
- `src/agent/templates.ts`: `askField(field)` in all 4 languages so only the genuinely missing/invalid field is asked.
- `src/agent/stateMachine.ts`: `initialAgentState(..., existingAddress?)` seeds NDR city/address defaults; NDR-seeded values
  are included in `effectiveKnown` for PII masking; `askedFor` tracking asks a missing field once then hands over;
  confirmation accepted only from `awaiting_confirmation`; `diagnostics` on `AgentTurnResult`; `"reminder"` action reserved.
- `migrations/004_agent_ask_tracking.sql`, `src/db/{repo,pgRepo,memoryRepo}.ts`, `src/eval/routes.ts`: persist
  `existingAddress` into `collected` at conversation start and persist `asked_for` across turns; pass `ndr.address` from
  `/api/eval/conversations`.
- `src/agent/scorer.ts`: `scoreConversation` returns `no_reply` for zero turns or exactly one `reminder` action, otherwise
  the last non-`none` action.
- Regression tests in `tests/agent/{stateMachine,scorer,validators}.test.ts` and `tests/eval/routes.test.ts` covering NDR
  defaults, targeted once-only asks + handover, `asked_for` persistence, `pincode_retries` persistence (a rejected
  pincode allows up to two further correction attempts before handover), `no_reply` scorer, gold/rejected sample
  pincodes, and PII-masked diagnostics. Updated `README.md`, `ARCHITECTURE.md`, and this log.

**Human-reviewed/changed:**
- User should run `npm run migrate` for `004_agent_ask_tracking.sql`, `npm test`, `npm run build`, then replay
  `--id CONV001 --verbose` and `--offset 20 --limit 20 --delay-ms 200` (AI ran none of these).

**Notes:**
- No real `.env` was read, printed, created, or edited by AI. No per-sample ID special cases; all fixes are root-cause.

## P3 pincode follow-up (2026-12-23)

**AI-generated:**
- `src/agent/stateMachine.ts`: added `pincodeRetries` with `MAX_PINCODE_RETRIES=2`; rejected pincode re-asks (allows >=1 more attempt) and hands over only after allowed attempts are exhausted; valid pincode resets counter.
- `migrations/005_pincode_retries.sql` + `src/db/{repo,pgRepo,memoryRepo}.ts` + `src/eval/routes.ts`: persisted `pincode_retries`.
- Regression tests in `tests/agent/stateMachine.test.ts` and `tests/eval/routes.test.ts`.

**Human-reviewed/changed:**
- User requested the 11 rejected-pincode sample IDs and a live replay verdict (`--id --verbose`) before fix confirmation.

## P4 safe write-backs, timeline, one reminder (2026-12-23)

**AI-generated:**
- `migrations/006_p4_writeback.sql`: extends `actions_ledger` (`normalized_payload`, `last_verified_at`, unique logical-action index, status index), adds reminder-due index, conversation `resolved_at`, and conversation_state writeback fields.
- `src/db/{repo,memoryRepo,pgRepo}.ts`: P4 repo methods for timeline append/list, action ledger get/insert-pending/update (logical-action uniqueness), conversation resolve/handover, reminder schedule/cancel/claim (`FOR UPDATE SKIP LOCKED` in PG) / mark sent, NDR ingest dedupe; `saveAgentTurn` preserves resolved/closed status.
- `src/writeback/execute.ts`: deterministic idempotency key `(conversation_id, action_type, normalised payload)`; ledger insert-before-TMS; TMS action mapping (reattempt/address/prepaid/rto/opt-out-only); reattempt IST revalidation at write time; read-after-write verification on timeout/5xx/lost response; unknown => honest reply + takeover (no success claim); existing succeeded ledger row answered from ledger (no resend).
- `src/eval/routes.ts`: per-conversation in-process lock/queue; terminal conversations return polite already-handled reply (no second write); timeline events recorded (masked); writeback executed for `ready_to_write`/opt-out; reminder scheduled/rescheduled/cancelled; eval never waits for reminder.
- `src/reminders/{worker,templates}.ts`: background poller sends exactly one localized reminder, records `reminder_sent`, marks ops follow-up.
- `src/ingestion/ndr.ts` + `src/app.ts` + `src/server.ts`: optional NDR poller (env tenant key) and `POST /api/ndr/webhook` for `ndr.created`, both deduped by NDR event id; webhook returns 503 when not configured.
- `scripts/chaos.ts`: concurrent chaos against fake TMS (500/429/drop-after-success) proving no double reschedule.
- Tests: `tests/writeback/writeback.test.ts` (ledger idempotency, ambiguity+verification, unknown+takeover, closed no-second-write, opt-out never RTO), `tests/reminders/reminder.test.ts`, `tests/writeback/ingestion.test.ts`; updated route test for P4 writeback behavior.
- Docs: `README.md`, `ARCHITECTURE.md`, `.env.example`.

**Human-reviewed/changed:**
- User should review migration 006 on real Postgres and run `npm run migrate` in their environment (AI did not run DB migrations).

**Notes:**
- No `.env` read/printed. No replay or GEMINI_API_KEY calls run. No P5 started.