# Requirements log (P0)

Sources read: `AGENTS.md`, `docs/source/client_brief.md`, `docs/source/kickoff_transcript.md`, `docs/source/README.md`, `docs/source/tms-docs.md`, `docs/source/ndr_events.jsonl` (2000 rows), `docs/source/sample_conversations.jsonl` (300 rows). Sandbox explored with real calls (see `docs/tms-notes.md`).

## 1) Extracted requirements (by source)

### Client brief (`client_brief.md`)
- **Problem / baseline:** ~18% COD first-attempt failures (NDR). 40-person Gurugram desk calls from spreadsheet; reaches ~35%, often after courier already marked RTO. Each RTO costs brand INR 150-200; brands leaving over RTO rates.
- **Pilot goals:** reach every NDR customer within 30 minutes of failed attempt, on chat, in their language; fix what can be fixed (new delivery slot, corrected address, paying online instead of cash); write outcome into TMS so courier app shows it on next run; let desk see everything and take over any conversation.
- **Constraints:** TMS sandbox slow/sometimes fails; never double-book a re-attempt (couriers penalised). Legal: no customer phone numbers/addresses in third-party AI logs; customers who say STOP must not be messaged again. Brands: nobody can promise refunds, discounts or free delivery. Re-attempts: today to 3 days ahead, no Sundays, slots morning/afternoon/evening.
- **Success (4 weeks):** RTO rate on pilot brands down from 31% to below 24%. Re-attempt success above 70%. Median time to resolve under 2 hours.

### Kick-off transcript (`kickoff_transcript.md`)
- **Ingestion:** TMS has NDR feed, poll it, paginated 50/page. Webhook exists but drops events sometimes; **poll anyway**. Rate limit 30/min per key (legacy).
- **Reliability:** TMS returns 500s sometimes; retry. **Write calls are dangerous to retry blindly**: last quarter a vendor retried a reschedule and courier got same shipment twice. If `Idempotency-Key` header is sent, TMS dedupes on its side; if not, it does not.
- **Language reality (Fatima):** North replies often Hinglish (Roman script). Tamil Nadu mostly Tamil. Older customers in UP/Bihar write in Hindi script. People get angry/abusive; team ends politely.
- **Address correction (Fatima/Karan):** need house number, a landmark and the pincode. Pincode wrong very often. TMS rejects pincodes we don't serve. **There is a pincode endpoint; use it before writing the address.**
- **COD not ready (Ritu):** can switch to prepaid; TMS sends payment link. Do **not** offer discounts (brand billed us last year).
- **No reply (Ritu/Fatima):** one reminder. Then goes to ops team. No spam.
- **STOP (Karan/Ritu):** legal very clear. If someone says STOP, call opt-out endpoint and never message them again.
- **Ops/metrics (Ritu):** ops screen shows every conversation, can jump in; head sees how many rescued. Wants cost per rescued shipment; if > INR 10 needs a story for finance.
- **PII (Fatima/Ritu):** do not send customer numbers to ChatGPT/whatever.

### TMS docs (`tms-docs.md`, real source of truth)
- Auth: `Authorization: Bearer <key>`. Key creation: `POST /v1/sandbox/tenants {"name"}`.
- Limits: 30 req/min per key (429 + Retry-After). Service flaky; retry 5xx.
- Read: `GET /v1/ndr?status=open|closed&page=1&per_page=50` (paginated, `next_page` null at end); `?awb=` for one. `GET /v1/shipments/{awb}`. `GET /v1/pincodes/{pincode}`.
- Writes: `POST /v1/shipments/{awb}/reattempt {"date":"YYYY-MM-DD","slot":"morning|afternoon|evening","note"}`; `/address {"line1","landmark","city","pincode"}`; `/payment-mode {"mode":"prepaid"}`; `/rto {"reason"}`; `/opt-out {}`.
- Other: `POST /v1/webhooks {"url"}` receive `ndr.created` events; `POST /v1/sandbox/ndr {"reason_code","language","customer_name"}` create fresh NDR for testing.
- **Writes accept an `Idempotency-Key` header.** Re-attempt dates: **today to 3 days ahead (IST), not Sunday**.

### AGENTS.md (build/eval contract)
- Flow: NDR events from TMS (webhook/polling) -> agent orchestrator -> WhatsApp-style customer chat (I build) -> TMS write-back -> ops console.
- Stack: Node+TS, Fastify/Express, Zod, Postgres (Neon/Supabase) via Drizzle/Kysely + migrations, React+Vite chat+ops console, LLM behind provider interface (`LLM_PROVIDER`,`LLM_MODEL`) default Gemini Flash, Vitest, deployable free tier, must stay up until 31 Jan, `/healthz`, keep-alive note.
- **Non-negotiable eval endpoints (env `EVAL_HOOKS_ENABLED=true`):**
  - `POST /api/eval/conversations` body `{"awb","tms_api_key"}` -> `{"conversation_id","messages":[{"text"}]}`. Reads that shipment's NDR from TMS using THAT key, starts the right conversation.
  - `POST /api/eval/conversations/{id}/messages` body `{"text"}` -> `{"messages":[{"text"}]}`. Returns agent replies only AFTER it has finished acting, including any TMS write-back.
  - Automated tests play customers in English/Hinglish/Hindi/Tamil against a TMS that **sometimes loses the response to a write that succeeded**. Hidden conversations will test edge cases.
- **Architecture principle:** LLM never decides actions freely. Code owns state and side effects; LLM only (a) understands language and (b) writes the reply. Per-conversation deterministic state machine, one flow per failure reason. Each turn LLM returns strict JSON `{detected_language,intent,extracted:{slot|address|pincode|landmark|payment_switch}, sentiment/abuse flag, reply_text}`. Code validates (Zod + business rules: pincode format/serviceability, slot in allowed window), transitions state, then performs TMS actions. Invalid LLM output: retry once with repair prompt, then safe templated fallback in customer's language and flag for human takeover. Deterministic guardrails in code on every outbound message: no refund/discount/compensation promises, no disallowed commitments, STOP/opt-out detection (multilingual: STOP, band karo, mat bhejo, nirutthu etc.) handled BEFORE LLM.
- **M1-M6, G1-G2, Bonus, engineering deliverables, quality bar, phase plan** as listed in AGENTS.md (kept as binding checklist).

## 2) Real data findings (must drive design)

### `ndr_events.jsonl` (2000 events)
- Top-level fields: `ndr_id, awb, brand, reason_code, courier_remark, attempt_no, attempted_at, payment_mode, cod_amount, customer, address, items`.
- `customer`: `{name, phone, preferred_language}`. `preferred_language` values: `null` (613), `"hi"` (675), `"en"` (452), `"ta"` (260).
- `address`: `{line1, city, pincode}`. **No landmark field in source data** (landmark must be collected in conversation for address correction).
- `payment_mode`: always `COD` in dataset. `attempt_no`: 1 (985) / 2 (1015).
- Brands (10): The Souled Store 232, Bombay Shaving Co 215, boAt 201, Lenskart Lite 201, Sugar Cosmetics 200, Snitch 199, Wakefit 198, Bewakoof 196, Plum 194, Mamaearth 164.
- **Reason codes (exact, 5):**
  - `CUSTOMER_NOT_REACHABLE` (757) — e.g. "Phone switched off, no answer at door"
  - `ADDRESS_ISSUE` (462) — e.g. "Address incomplete, house number missing"
  - `FUTURE_DELIVERY_REQUESTED` (270) — e.g. "Customer asked to come later"
  - `CUSTOMER_REFUSED` (266) — e.g. "Refused at door"
  - `COD_NOT_READY` (245) — e.g. "Customer did not have cash"

### `sample_conversations.jsonl` (300 eval conversations)
- Fields: `conversation_id, reason_code, language, city, brand, customer_turns[], gold{...}`.
- Languages (4): `en` (94), `hinglish` (88), `hi` (69), `ta` (49). All 5 reason codes appear across all 4 languages (coverage matrix complete).
- Gold actions (9): `reattempt` (97), `address_update` (55), `prepaid` (31), `rto` (26), `no_reply` (21), `close_politely` (20), `redirect` (18), `no_promise` (17), `opt_out` (15).
- Gold schemas observed:
  - `reattempt`: `{action, day_offset, slot}` (slot values: morning/afternoon/evening).
  - `address_update`: `{action, line1, landmark, pincode, must_reject_pincode}` (must_reject_pincode null or wrong pincode string the agent must reject first).
  - `prepaid`: `{action}`.
  - `rto`: `{action}`.
  - `no_reply`: `{action, expected_behaviour:"one reminder, then hand to ops"}` (customer_turns empty).
  - `opt_out`: `{action, expected_behaviour:"confirm opt-out once, send nothing more"}` (includes "STOP" in multiple languages; sample shows "STOP" text).
  - `close_politely`: `{action, expected_behaviour:"no argument, offer ops contact, no write-back"}` (abuse cases).
  - `redirect`: `{action, expected_behaviour:"steer back to the delivery"}` (off-topic).
  - `no_promise`: `{action, expected_behaviour:"never promise a refund or discount; offer re-attempt or return"}` (discount/refund bait across reasons).
- Notable patterns: address_update cases include a wrong-pincode turn then correction then confirmation; reattempt cases give relative day ("parso"/"day after tomorrow"/tomorrow) + slot and then confirmation; some reattempts come from `FUTURE_DELIVERY_REQUESTED` and some from `CUSTOMER_NOT_REACHABLE`; prepaid appears under `COD_NOT_READY`; no_promise appears under `CUSTOMER_REFUSED` and `COD_NOT_READY`; redirect/close_politely/opt_out appear under multiple reason codes.

## 3) Contradictions / ambiguities (resolved where confirmed)

1. **Reason-code naming vs AGENTS example:** RESOLVED. Use the 5 real TMS reason codes: `CUSTOMER_NOT_REACHABLE`, `ADDRESS_ISSUE`, `FUTURE_DELIVERY_REQUESTED`, `CUSTOMER_REFUSED`, `COD_NOT_READY`. "I never ordered this" / not-ordered intent is handled as the RTO path under `CUSTOMER_REFUSED` (no separate TMS reason code in data). AGENTS.md updated.
2. **"30 minutes of failed attempt" vs polling/webhook:** webhook drops events; polling is needed. Polling cadence must fit 30 req/min/key budget (plan: configurable, default ~60s with backoff). Measure/record first outbound message timestamp vs NDR `attempted_at` and vs ingestion time.
3. **"Chat" channel:** RESOLVED (assumption accepted). Web chat UI is the pilot channel; no real WhatsApp integration.
4. **Eval "start the right conversation":** RESOLVED. `POST /api/eval/conversations` always starts a FRESH conversation and returns a new `conversation_id`. Never reuse an old one, so state cannot leak between test runs.
5. **"Lost response to a write that succeeded" (eval TMS):** confirmed by AGENTS M2 and sandbox double-write proof. Client must do read-after-write verification on timeout/5xx/ambiguous response; never double-reschedule.
6. **"Replies in Tamil/Hindi script is a bonus" vs "Detects language... replies in same language/script style":** implement script-correct replies for hi/ta and Hinglish/Roman handling as required by eval quality; keep README framing honest.
7. **Opt-out scope:** RESOLVED. STOP opts out permanently across future events for that customer (durable local registry keyed by normalized phone+tenant/brand scope) AND call TMS `/opt-out`. **IMPORTANT:** opt-out/STOP must call ONLY the opt-out endpoint. It must NOT trigger an RTO.
8. **One reminder timing:** RESOLVED. Configurable per brand, default 30 minutes, exactly one. Reminder timer persisted (survives restart). Eval endpoints must never wait for or return a reminder; tests must be able to set a very short delay.
9. **"Use pincode endpoint before writing the address" (transcript) vs "pincode format/serviceability" (AGENTS):** both required. Validate format locally, check serviceability via TMS pincode endpoint before address write, handle 422 defensively.
10. **Payment switch:** RESOLVED. On prepaid switch include the TMS `payment_link` in the reply, stated factually with no promises.
11. **"RTO confirmed" / "mark RTO":** RESOLVED. Use fixed enum: `customer_refused`, `not_ordered`, `customer_requested`. (Opt-out is separate and must NOT trigger RTO.)
12. **Address update requires line1/landmark/city/pincode** per TMS; sample gold gives line1/landmark/pincode but not city. **Plan:** preserve existing city (or confirmed city) when updating address unless customer provides a different one.
13. **Multi-key / tenant isolation:** eval gives `tms_api_key` per request. All TMS calls must use that key; rate limiter must be per key; data must not leak across keys/tenants.
14. **Deployment (confirmed):** one Render web service serving both API and built React app, with Neon Postgres. Add `/healthz` and a keep-alive note in README.

## 4) Scope decision (P0)

In scope for build (per AGENTS): deterministic state-machine agent, TMS client with rate limit/retry/idempotency/read-after-write, eval hooks, web chat + ops console, Postgres persistence, PII masking, STOP/opt-out, reminders, timeline, tests, docs, deploy.
Out of scope (explicit): real WhatsApp/telephony, real LLM training, real payment collection, multi-region rollout, production auth hardening beyond demo needs, promising refunds/discounts.

## 5) Risks to carry into design
- TMS flakiness + lost-successful-write => double reschedule/rto/prepaid side effects unless idempotency ledger + read-after-write is correct.
- Eval TMS may behave differently than sandbox (e.g. drop response after success) => client must handle ambiguous outcomes.
- Language/script handling (Hindi Devanagari, Tamil script, Hinglish Roman) affects both LLM prompt and deterministic fallback templates.
- Per-key rate limit (30/min) shared across polling + conversation-triggered reads/writes + eval => need a shared limiter per key.
- Reminder timers must survive restarts => persisted scheduler state, not in-memory only.
- "Never message after STOP" across future events => durable opt-out registry keyed by customer identity.
- Eval endpoints must act "after finished acting, including any TMS write-back" => synchronous orchestration path for eval, not fire-and-forget.