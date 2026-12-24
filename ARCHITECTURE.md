# Architecture notes (P3-P6)

Status: P2 deployed skeleton + P3 agent core + P4 write-backs/reminders/ingestion + P5 durable opt-out + P6 ops console and customer chat demo. These notes will be expanded in P8.

## System overview

```mermaid
flowchart LR
  Eval[Eval harness] -->|POST /api/eval/conversations*| App[Fastify API on Render]
  Eval -->|POST /api/eval/conversations/:id/messages*| App
  Ops[Ops browser /ops] -->|/api/ops/* cookie auth| App
  Chat[Customer demo /chat] -->|/api/chat/*| App
  Monitor[Uptime monitor] -->|GET /healthz| App
  App -->|GET /v1/ndr?awb=...| TMS[TMS sandbox]
  App -->|GET /v1/pincodes/:pincode| TMS
  App -->|POST /v1/sandbox/tenants (server-side demo)| TMS
  App -->|PII-masked JSON prompts| LLM[Gemini primary / fallback]
  App -->|SQL| DB[(Neon Postgres)]
  App -.->|P4+: write-backs / reminders| TMS
```

`*` eval routes are registered only when `EVAL_HOOKS_ENABLED=true` (otherwise 404). Ops console/API routes are registered but return 404 when `OPS_USERNAME`, `OPS_PASSWORD`, and `OPS_SESSION_SECRET` are not all set.

## Data model (current migrations)

- `conversations` (`migrations/001_init.sql`, `002_conversation_tms_key.sql`)
  - `id` (UUID), `tenant_key` (SHA-256 hash of `tms_api_key`, for tenant scoping),
    `tms_key_encrypted` (AES-256-GCM ciphertext string), `awb`, `ndr_id`, `brand`,
    `reason_code`, `language`, `status`, `created_at`, `updated_at`,
    `last_customer_message_at`, `last_agent_message_at`.
- `messages`: `id`, `conversation_id`, `role`, `text`, `language`, `metadata`, `created_at`.
- `conversation_state` (`001_init.sql`, extended by `003_agent_state.sql`, `004_agent_ask_tracking.sql`,
  `005_pincode_retries.sql`, `006_action_idempotency.sql`, `008_ops_pause.sql`): `state` (agent phase),
  `reason_code`, `language`, `collected` (NDR-seeded + validated fields), `pending_action`, `asked_for`
  (last genuinely missing address field asked once), `pincode_retries` (rejected pincode submissions),
  `redirect_count`,
  `opted_out`, `handed_over`, `ops_paused` (P6 human takeover: agent must not reply while true),
  `outcome_action`, `outcome_status`, `updated_at`.
- `agent_turns` (`003_agent_state.sql`): one row per agent turn with `turn_index`, `model`
  (model name only), prompt/completion/total tokens, `fallback_used`, `handed_over`, `outcome_action`.
  Used for the cost-per-rescued-shipment metric.
- `event_timeline`, `actions_ledger` (P4 idempotent write ledger), `reminders` (P4), `opt_outs` (P5 durable opt-out registry, HMAC-SHA256 hash only), `ndr_events` (P4 ingestion dedupe).

## TMS API key at rest

- **Encrypt**: `src/lib/crypto.ts` uses AES-256-GCM with a fresh random 12-byte IV per record;
  the 32-byte AES key is `SHA-256(TMS_KEY_ENCRYPTION_SECRET)` (env var, 32+ chars, `sync: false` in `render.yaml`).
  Serialized format: `v1:<base64(iv)>:<base64(tag)>:<base64(ciphertext)>`.
- **Why encryption instead of hash-only**: `/api/eval/conversations/{id}/messages` receives only
  `{"text"}`, so later TMS calls (write-backs, reminders, status polling) need the tenant's key
  without it being present in that request. A SHA-256 hash cannot be reversed for `Authorization: Bearer`.
- **Scoping**: `tenant_key` (SHA-256 of the key) is still stored and used to scope repository reads.
- **Access**: `loadConversationTmsKey(repo, conversationId, encryptionSecret)` in
  `src/lib/tmsKeyStore.ts` is the only decryption helper and is intended **only inside the TMS call path**.
  Never log or return the decrypted key or ciphertext.
- **Errors**: GCM auth failures are opaque (`Failed to decrypt`); `maskSecretsInError` redacts
  key-shaped strings, `v1:...` ciphertext, and the encryption secret from logged error messages.
  Route-level JSON errors are static and never include secrets or stack traces.
- **Rotation caveat**: changing `TMS_KEY_ENCRYPTION_SECRET` makes existing stored keys undecryptable;
  key rotation/migration is not implemented in P2.

## P3 conversation agent core

- **Code owns state** (`src/agent/stateMachine.ts`): phases `opened -> collecting -> awaiting_confirmation -> ready_to_write`,
  plus `closed_opted_out`, `closed_abuse`, `handed_over`. The LLM only extracts meaning and drafts reply text;
  the state machine decides every transition for all 5 real reason codes. P4 will execute writes for `ready_to_write`.
- **Pre-LLM guards** (`src/agent/guards.ts`): abuse -> polite close with no engagement (checked before opt-out so
  "stop wasting my time" is abuse, not opt-out), opt-out -> `closed_opted_out` (never RTO), refund/discount request ->
  `no_promise`, off-topic -> at most one polite redirect. Multilingual: English, Hindi (Devanagari/Roman),
  Tamil (script/Roman), Hinglish.
- **PII masking** (`src/lib/piiPrompt.ts`, reusing `src/lib/pii.ts`): names, phones, emails, address lines, landmarks,
  cities and pincodes are replaced by stable placeholders (`[NAME_1]`, `[ADDRESS_LINE1_1]`, ...) before the prompt.
  The LLM never sees real PII; code restores placeholders before validation.
- **Provider / resilience** (`src/llm/gemini.ts`, `src/agent/llmClient.ts`, `src/agent/factory.ts`): strict Zod-validated
  JSON (`src/agent/llmOutput.ts`); invalid JSON gets one repair prompt (with validation issue paths only), then a safe
  templated fallback in the customer's language with human takeover. Primary 429/500/503 -> one backoff -> same request
  on `LLM_FALLBACK_MODEL` -> templated fallback + human takeover if that also fails. Model names come from env, never
  hard-coded; only model names and token counts are logged/stored.
- **NDR defaults + targeted asks** (`src/agent/stateMachine.ts`, `src/eval/routes.ts`): `conversation_state.collected` is
  seeded from the NDR `address` on file (`city` and any known address fields); customer-extracted fields override defaults.
  Only the first missing/invalid address field is asked (via `askField`, in the customer's language); the same field is
  never asked twice — a still-missing field hands over to a human. Confirmation is only accepted from `awaiting_confirmation`,
  so a rejected address cannot skip validation on "Yes, correct".
- **Validation in code** (`src/agent/validators.ts`, `src/lib/time.ts`): IST date today..+3 (not Sunday), slot
  `morning|afternoon|evening`, 6-digit pincode + `GET /v1/pincodes/{pincode}` valid and serviceable, address requires
  line1/landmark/city/pincode. Invalid values are rejected and re-asked; a pincode correction is handled in code
  without another LLM call. Other missing fields are asked only once; a rejected pincode allows up to two further
  correction attempts (persisted as `pincode_retries`) before handover. Validation results and PII-masked extracted values are returned as `diagnostics` on each turn.
- **Outbound guardrail**: every outbound message is checked for money-off promises and internal reason codes / technical
  text and replaced with a safe template. "I never ordered this" enters the RTO-confirmation path with no argument.
- **Replay harness** (`scripts/replay-samples.ts`, `src/agent/scorer.ts`): replays `docs/source/sample_conversations.jsonl`
  through the agent with `--id`, `--offset`, `--limit`, `--delay-ms`, `--verbose`, `--quiet` (default). Verbose prints
  PII-masked customer text, extracted fields, state before/after, validator rejection, and masked reply per turn.
  `scoreConversation` treats `gold=no_reply` as correct for zero agent turns or exactly one `reminder` action.

## Sequence: one eval conversation (P2 + P3 agent)

```mermaid
sequenceDiagram
  participant E as Eval harness
  participant A as App
  participant T as TMS
  participant D as Postgres
  E->>A: POST /api/eval/conversations {awb, tms_api_key}
  A->>A: encrypt tms_api_key; SHA-256 tenant_key
  A->>T: GET /v1/ndr?awb=... (Bearer key)
  T-->>A: NDR item (reason_code, preferred_language, address)
  A->>A: templated opening (5 reason codes x 4 languages)
  A->>D: INSERT conversation (tenant_key, tms_key_encrypted) + opening message + NDR-seeded collected state
  A-->>E: {conversation_id, messages:[{text}]}
  E->>A: POST /api/eval/conversations/:id/messages {text}
  A->>D: load conversation by id (tenant scoped) + agent state
  A->>A: pre-LLM guards -> PII mask -> Gemini JSON -> validate -> confirm
  opt address_update
    A->>D: loadConversationTmsKey (only inside TMS call path)
    A->>T: GET /v1/pincodes/:pincode
  end
  A->>D: persist customer + agent messages, agent state, agent_turns usage
  A-->>E: {messages:[{text}]}
```

Every `POST /api/eval/conversations` creates a **fresh** conversation (new UUID); no state is reused.

## Failure handling (P2)

- Bad JSON body -> `400 BAD_BODY`; unknown conversation or missing NDR -> `404`.
- TMS `401` -> `401 TMS_UNAUTHORIZED`; TMS `404` -> `404 NDR_NOT_FOUND`; TMS 5xx/429/timeout -> `502 TMS_UNAVAILABLE`.
- `/healthz` runs `SELECT 1` through the same `HealthChecker` interface as production persistence:
  `200 {ok:true, db:"ok"}` or `503 {ok:false, db:"down"}`.
- TMS client (P1): per-API-key token bucket (`TMS_RATE_LIMIT_PER_MIN`), retry only 5xx/timeout/429
  honoring `Retry-After`, mandatory `Idempotency-Key` on writes, read-after-write verification on ambiguous write failures.

## P4 (safe write-backs, timeline, one reminder)

- **Ledger-first writes** (`src/writeback/execute.ts`): `ready_to_write` (and opt-out) outcomes are executed through a
  logical-action ledger (`actions_ledger`, migration `006_p4_writeback.sql`). The row is inserted as `pending` **before**
  the TMS call. Idempotency key is deterministic from `(conversation_id, action_type, normalised payload)` and stored as
  the row id; a unique index on `(conversation_id, action_type)` ensures one logical action row per conversation/action.
  A non-succeeded existing row is never re-sent blindly; it is read-after-write verified first. This prevents double
  reschedules even when a different TMS key/payload would create a new TMS-side reservation.
- **TMS calls**: reattempt/address/payment-mode/rto/opt-out map 1:1 to TMS endpoints. Reattempt date is re-validated in
  IST at write time. The decrypted TMS key is loaded only inside the TMS call path. Opt-out calls `/opt-out` only.
- **Ambiguity**: timeout/5xx/lost response => read-after-write verification (`GET /shipment`); ledger becomes
  `succeeded|failed|unknown`. Unknown means honest "noted, team will confirm" reply + takeover flag, never success.
- **Concurrency/restart safety**: per-conversation in-process lock in eval routes; ledger + DB status survive restart.
  Resolved/handed-over/closed conversations return a polite already-handled reply and never write again.
- **Timeline**: append-only `event_timeline` rows (masked details only; no plaintext PII/keys).
- **Reminder**: one pending reminder per conversation, rescheduled on customer replies while awaiting, cancelled on
  terminal outcomes. Background worker (`src/reminders/worker.ts`) polls due rows with `FOR UPDATE SKIP LOCKED`, sends
  one localized reminder, records `reminder_sent`, then marks ops follow-up (`handed_over`) with no further messages.
  Eval endpoints never wait for reminders.
- **NDR ingestion**: optional poller (`src/ingestion/ndr.ts`) using env tenant API key + `POST /api/ndr/webhook`
  (`ndr.created` payloads), both deduped by `(tenant_key, ndr_id)`.

## Trade-offs and next

- Trade-off: storing encrypted credentials raises the importance of `TMS_KEY_ENCRYPTION_SECRET`
  custody (Render secret, never committed); in exchange, background work after the start request works.
  `TMS_KEY_ENCRYPTION_SECRET` is required even for `npm run migrate` via `loadEnv`.
- P3 trade-offs: regex-based PII masking + multilingual guard patterns keep the agent deterministic and cheap,
  but unusual address formats or novel opt-out phrasing may still reach the LLM or need broader patterns; the replay
  harness uses a local pincode checker matching the TMS sandbox rule (6 digits, not `999999`) since sample rows carry
  no TMS key.
- P4 trade-offs: per-conversation locking is in-process (single Render instance) while the ledger/DB state provides
  cross-restart safety; a multi-instance deployment would need DB advisory locks. Unknown write outcomes are
  conservatively handed over (no retry resend) to avoid double-reschedule risk.
- Next (not started): P5+ (UI/ops tooling/eval hardening as defined by AGENTS.md) — do not start without instruction.

## P6 ops console + customer chat demo

- **Ops auth**: /api/ops/login checks OPS_USERNAME/OPS_PASSWORD with constant-time comparison (SHA-256 digest + 	imingSafeEqual) and issues a signed HMAC-SHA256 ops_session httpOnly cookie (OPS_SESSION_SECRET). Login is rate-limited in-memory (10 attempts / 10 min / IP). All /api/ops/* data endpoints require a valid session.
- **Disabled mode**: if OPS_USERNAME, OPS_PASSWORD, or OPS_SESSION_SECRET is missing, ops routes return 404 and the server starts normally.
- **Human takeover**: takeover sets conversation_state.ops_paused=true + handed-over status and cancels reminders; handback clears pause, sets waiting_customer, and reschedules reminder. While paused, eval/chat message handlers store the customer message/timeline but return no agent reply. Human replies (POST /api/ops/conversations/:id/messages) require takeover and are blocked for opted-out customers.
- **Customer chat demo**: /api/chat/demo/session creates a sandbox TMS tenant server-side (POST /v1/sandbox/tenants), stores the API key only in server memory, and returns a demo session id + NDR options. /api/chat/demo/conversations and /api/chat/conversations/:id/messages reuse the same agent state machine/writeback code as eval routes. Chat endpoints are IP rate-limited.
- **Metrics**: GET /api/ops/metrics reports contacted, resolved, rescued (successful reattempt/address_update/prepaid write-backs), opt-outs, handed over, contact rate within 30 minutes (first customer message within 30 minutes of conversation creation), avg/median time to resolve, token usage, and optional INR cost from LLM_PRICE_INPUT_PER_M / LLM_PRICE_OUTPUT_PER_M.
- **Web UI**: web/ is a Vite+React SPA built into web/dist and served by Fastify from the same Render service (/ops, /chat).
