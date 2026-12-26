# Architecture

## Overview

```mermaid
flowchart LR
  TMS["TMS sandbox API"] -->|"poll or webhook"| ING["Ingestion: NDR poller and /api/ndr/webhook"]
  ING --> DB[("Postgres")]
  CUST["Customer web chat /chat"] --> ORCH["Conversation orchestrator: Fastify routes and state machine"]
  EVAL["Eval hooks: /api/eval/conversations and /messages"] --> ORCH
  ORCH -->|"structured JSON prompt"| LLM["Gemini LLM (PII-masked prompt)"]
  LLM --> ORCH
  ORCH -->|"confirmed outcome"| WB["Write-back executor"]
  WB -->|"idempotent TMS calls"| TMS
  WB --> DB
  ORCH --> DB
  REM["Reminder worker"] --> DB
  OPS["Ops console /ops"] --> API["Ops API"]
  API --> DB
```

## Components (real code)

- **Fastify app** (`src/app.ts`): serves `/healthz`, `/api/ndr/webhook`, eval/chat/ops routes, and static web (`web/dist`) when present. Starts reminder worker (and poller when configured) on boot.
- **TMS client** (`src/tms/*`): typed client + rate limiter + retry/timeout handling. Logs only PII-safe/key-safe metadata.
- **Ingestion** (`src/ingestion/ndr.ts`): poller (`listNdr` pages) and webhook ingestion; dedup by `(tenant_key, ndr_id)`; skips opted-out customers / TMS opted_out records.
- **Agent** (`src/agent/*`): state machine + rule guards + LLM client. LLM returns strict JSON (`detected_language`, `intent`, `extracted`, `abuse`, `reply_text`); code validates/guards before acting.
- **Write-back** (`src/writeback/execute.ts`): normalizes action, enforces ledger/idempotency, calls TMS, does read-after-write verification on ambiguity, records timeline.
- **Ops** (`src/ops/routes.ts` + `web/src/*`): session-cookie auth, conversation list/detail, takeover/handback, human reply, metrics.
- **Storage** (`src/db/*`): Postgres repo + migrations; in-memory repo used by tests.

## Data model (Postgres)

| Table | Purpose / key columns |
|---|---|
| `schema_migrations` | applied migration ids (`id`, `applied_at`). |
| `brand_configs` | per-brand config schema (`name`, tone, allowed_actions/languages/slot_windows, reminder_delay_minutes). *Not wired to runtime behavior.* |
| `ndr_events` | ingested NDRs; unique `(tenant_key, ndr_id)`; `awb`, `reason_code`, `attempted_at`, `payload` (sanitized), `customer_hash`, `source`. |
| `conversations` | conversation record; `tenant_key`, `awb`, `ndr_id`, `brand`, `reason_code`, `language`, `status`, `customer_hash`, `tms_key_encrypted`, `attempted_at`, `created_at/updated_at/resolved_at/closed_at`, last message timestamps. |
| `conversation_state` | current agent state (`state`, `reason_code`, `collected` jsonb, `pending_action`, `language`, `asked_for`, `pincode_retries`, `redirect_count`, `opted_out`, `handed_over`, `ops_paused`, writeback fields). |
| `messages` | append-only chat messages (`conversation_id`, `role` customer/agent/system/human, `text`, `language`, `metadata`). |
| `agent_turns` | per-turn LLM usage (`model`, token counts, `fallback_used`, `handed_over`, `outcome_action`) — no prompts/PII. |
| `actions_ledger` | idempotent write-back gate (`id` = idempotency key, `conversation_id`, `action_type`, `normalized_payload`, `status` pending/succeeded/failed/unknown, `tms_response`, `error`, `last_verified_at`). Unique `(conversation_id, action_type)` where conversation_id not null. |
| `event_timeline` | append-only audit (`tenant_key`, `conversation_id`, `awb`, `event_type`, `detail` jsonb). |
| `opt_outs` | durable opt-out registry (`tenant_key`, `customer_hash` HMAC-SHA256, `source_conversation_id`, `source`); unique `(tenant_key, customer_hash)`. No raw phone. |
| `reminders` | one reminder per conversation (`conversation_id` unique, `due_at`, `status` pending/sent/cancelled, `attempts`, `sent_at`). |
| `tms_call_logs` | TMS call metadata (`method`, `path`, `status`, `ok`, `latency_ms`, `attempt`, `idempotency_key`) — no secrets/bodies. |

## Sequence (one rescue)

```mermaid
sequenceDiagram
  participant C as Customer
  participant API as Chat/Eval API
  participant SM as State machine
  participant LLM as Gemini (masked)
  participant TMS as TMS
  participant DB as Postgres

  API->>TMS: listNdr/getShipment (lookup)
  API->>DB: create conversation + state + opening message + timeline
  API-->>C: opening message (reason/language template)
  C->>API: message
  API->>SM: runAgentTurn (guards + LLM)
  SM->>LLM: masked prompt (PII placeholders)
  LLM-->>SM: structured JSON
  SM-->>API: reply + outcome (collect/confirm/ready_to_write)
  API->>DB: append messages, state, turn usage, timeline
  C->>API: "yes" (confirm)
  API->>SM: confirm -> ready_to_write
  API->>DB: insert actions_ledger pending (idempotency key)
  API->>TMS: write (reattempt/address_update/prepaid/rto/opt_out) with Idempotency-Key
  TMS-->>API: success / ambiguous error
  API->>TMS: read-after-write verify when ambiguous
  API->>DB: mark ledger succeeded/failed/unknown + resolve/handover + timeline
  API-->>C: confirmed / honest unknown / already handled
```

## State machine (per reason code)

Common phases: `opened -> collecting -> awaiting_confirmation -> ready_to_write` then close (`resolved`/`opted_out`/`handed_over`/`closed_abuse`). The agent always confirms before any TMS write. Max one real question per turn; it re-asks only the genuinely missing/invalid field.

| Reason code | Collect | Confirm | Write-back action |
|---|---|---|---|
| `CUSTOMER_NOT_REACHABLE` | preferred day (today..+3, not Sunday, IST) + slot (`morning`/`afternoon`/`evening`) | reattempt date+slot | `reattempt` |
| `ADDRESS_ISSUE` | full address (line1, landmark, city, 6-digit pincode); can use NDR address-on-file only with explicit confirmation; pincode validated via TMS pincode check (limited retries, then handover) | updated address | `address_update` (and may also schedule reattempt flow when requested; address required before address-issue reattempt) |
| `FUTURE_DELIVERY_REQUESTED` | preferred day + slot (same window rules) | reattempt date+slot | `reattempt` |
| `CUSTOMER_REFUSED` | clarify intent: reattempt / return-to-sender / not-ordered; no refund/discount promises | RTO or reattempt (as applicable) | `rto` (reason `customer_refused` / `not_ordered` / `customer_requested`) or `reattempt` |
| `COD_NOT_READY` | choose reattempt OR prepaid switch | reattempt or prepaid | `reattempt` or `prepaid` |

Special guards (all reason codes): explicit STOP/opt-out -> local opt-out + TMS `/opt-out` only (never RTO); abuse -> polite close; off-topic -> one redirect then handover; refund/discount/compensation -> refuse promise; "not ordered" handled safely (RTO only after confirmation).

## Idempotency ledger and read-after-write

- **Key:** `deterministicIdempotencyKey(conversationId, actionType, normalizedPayload)` = `ndr-<actionType>-<sha256(canonical json)[0..32)>`. Same normalized action => same key. The key is also sent as the TMS `Idempotency-Key`.
- **Ledger gate:** a row is inserted in `actions_ledger` (`pending`) *before* the TMS call. There is one logical action per `(conversation_id, action_type)` (unique index) and the row stores the idempotency key as `id`.
- **Why the idempotency key alone is not enough (observed in the sandbox):** the TMS deduplicates only when the same `Idempotency-Key` is sent. Without a key, two identical reattempt calls created two `REATTEMPT_SCHEDULED` entries; with a different key and a different payload the TMS rescheduled again. So correctness cannot rely on the key. The `actions_ledger` allows one logical action per `(conversation_id, action_type)`: the row is written before the call, and a `succeeded` or `unknown` row is never sent again. The one deliberate exception is a definitive 4xx rejection (for example a bad date): the customer may correct the payload, and the same ledger row is reset to `pending` with a new key.
- **Ambiguity:** timeout/5xx/network drop after send = ambiguous. The executor does read-after-write verification (`getShipment` and checks the expected field). If verified landed -> mark `succeeded` and close; if not verified -> mark `unknown`, hand over, send an honest "noted, team will confirm" reply. No blind resend.
- **Duplicate requests:** existing `succeeded` => "already handled"; existing `unknown`/same-failed => verify then either confirm or hand over (no duplicate write).

## Opt-out registry (STOP)

- Phone is normalized and stored only as `HMAC-SHA256(OPT_OUT_HASH_SECRET, normalized_phone)` in `opt_outs` (`tenant_key`, `customer_hash`, source). No raw phone number stored.
- STOP/explicit opt-out is detected by rule (and honored even if LLM is unsure). Flow: register opt-out hash, mark conversation opted out, call TMS `/opt-out` only, cancel reminders, append timeline. **STOP never triggers RTO**.
- Poller/webhook ignore NDRs for opted-out hashes; opening-message path also blocks opted-out customers.

## PII masking

- `maskForPrompt` replaces known PII (name/phone/address fields/pincode) with placeholders before LLM calls; LLM output is schema-validated and outbound-guarded.
- Logs/timeline store masked/safe details (no raw secrets, no raw TMS key, no prompt/response bodies). TMS call logs record metadata only.
- TMS key is encrypted at rest per conversation (AES-256-GCM, `TMS_KEY_ENCRYPTION_SECRET`); decrypted only inside the TMS call path.
- Ops API masks phone-like strings in messages and masks street address fields (`line1`, `landmark`) by field name on the server; city/pincode/date/slot remain visible. UI also applies the same display policy.

## Reminder worker

- In-process interval worker (`startReminderWorker`): claims due reminders in batches (`claimDueReminders`), then for each claimed row rechecks opt-out/conversation/agent state (resolved/closed/handed_over/opted_out/ops_paused) before sending.
- Sends one templated follow-up, appends message + `reminder_sent` timeline, marks reminder sent, marks conversation `ops_followup`, cancels pending reminder. One reminder per conversation (unique). Claimed rows are drained even during stop.

## Failure handling

| Failure | Handling |
|---|---|
| TMS 5xx / timeout / network drop | treated as ambiguous for writes: read-after-write verify; if not confirmed -> ledger `unknown`, handover, honest reply. TMS client retries safe reads/idempotent writes per policy. |
| TMS 429 | rate-limited; surfaced as unavailable/rate-limited; client limiter/retry policy applies. |
| TMS 4xx (definitive) | write marked failed (no blind resend). Corrected payload may retry with a new idempotency key (ledger-gated). Bad/unauthorized input surfaced as 4xx/clear error. |
| Lost response after TMS accepted | ambiguous path + read-after-write verify prevents double-send; idempotency key same for same payload. |
| LLM failure / invalid JSON / timeout | primary -> fallback model (if configured) -> one JSON repair attempt (schema-issue paths only) -> safe handover / deterministic fallback reply; no unsafe write. |
| DB down | `/healthz` returns 503; requests that need DB fail. |
| Process restart | state is in Postgres (conversations/state/ledger/reminders). In-process lock/queues are lost (single-instance assumption); claimed reminder drain is handled in-process on stop. |
| Duplicate webhook/poller NDR | deduped by `(tenant_key, ndr_id)` / opt-out checks. |

## Trade-offs / next

- **Trade-offs:** in-process locking and in-process reminder worker (simple, single-instance); deterministic state machine over free-form LLM actioning; strict JSON schema instead of tool-calling; Postgres as source of truth; no SSE/WebSocket for ops UI.
- **Next (not done):** multi-instance-safe locking/worker (DB lease / queue), real WhatsApp/voice channel, per-brand runtime config, richer ops SLA dashboard + SSE, production-grade alerting/on-call, stronger auth/SSO for ops, fuller replay/hidden-test harness against real model matrix.