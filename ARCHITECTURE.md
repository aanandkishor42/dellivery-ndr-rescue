# Architecture notes (P2 + encrypted-key fix)

Status: P2 deployed skeleton. No LLM, state machine, TMS writes, reminders, or ops console yet. These notes will be expanded in P8.

## System overview

```mermaid
flowchart LR
  Eval[Eval harness] -->|POST /api/eval/conversations*| App[Fastify API on Render]
  Eval -->|POST /api/eval/conversations/:id/messages*| App
  Monitor[Uptime monitor] -->|GET /healthz| App
  App -->|GET /v1/ndr?awb=...| TMS[TMS sandbox]
  App -->|SQL| DB[(Neon Postgres)]
  App -.->|P4+: write-backs / reminders| TMS
```

`*` routes are registered only when `EVAL_HOOKS_ENABLED=true` (otherwise 404).

## Data model (current migrations)

- `conversations` (`migrations/001_init.sql`, `002_conversation_tms_key.sql`)
  - `id` (UUID), `tenant_key` (SHA-256 hash of `tms_api_key`, for tenant scoping),
    `tms_key_encrypted` (AES-256-GCM ciphertext string), `awb`, `ndr_id`, `brand`,
    `reason_code`, `language`, `status`, `created_at`, `updated_at`,
    `last_customer_message_at`, `last_agent_message_at`.
- `messages`: `id`, `conversation_id`, `role`, `text`, `language`, `metadata`, `created_at`.
- `conversation_state`, `event_timeline`, `idempotency_ledger` (schema ready, unused in P2).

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

## Sequence: one eval conversation (P2)

```mermaid
sequenceDiagram
  participant E as Eval harness
  participant A as App
  participant T as TMS
  participant D as Postgres
  E->>A: POST /api/eval/conversations {awb, tms_api_key}
  A->>A: encrypt tms_api_key; SHA-256 tenant_key
  A->>T: GET /v1/ndr?awb=... (Bearer key)
  T-->>A: NDR item (reason_code, preferred_language)
  A->>A: templated opening (5 reason codes x 4 languages)
  A->>D: INSERT conversation (tenant_key, tms_key_encrypted) + opening message
  A-->>E: {conversation_id, messages:[{text}]}
  E->>A: POST /api/eval/conversations/:id/messages {text}
  A->>D: load conversation by id (tenant scoped)
  A->>D: persist customer message + placeholder agent reply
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

## Trade-offs and next

- Trade-off: storing encrypted credentials raises the importance of `TMS_KEY_ENCRYPTION_SECRET`
  custody (Render secret, never committed); in exchange, background work after the start request works.
  `TMS_KEY_ENCRYPTION_SECRET` is required even for `npm run migrate` via `loadEnv`.
- Next (not started): P3 agent/state machine/LLM/structured outcomes; P4 will use
  `loadConversationTmsKey` inside the TMS write-back/reminder call path.
