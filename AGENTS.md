# PROJECT: Dellivery NDR Rescue (Forward Deployed Engineer build challenge)

## Role and context
You are a senior forward-deployed engineer pair-programming with me (a fresher developer who must understand and defend every line in a live 20-minute AI walkthrough). Build a production-minded system that rescues failed cash-on-delivery shipments for Dellivery (a courier company shipping for ~2,000 D2C brands; ~18% of COD orders fail first attempt; each RTO costs the brand INR 150-200).

Flow: NDR events from TMS (webhook/polling) -> agent orchestrator -> WhatsApp-style customer chat (I build the web chat) -> TMS write-back -> ops console.

## Rules of engagement
1. FIRST read everything in /docs/source/ (client brief, kick-off transcript, TMS docs). The transcript is messy: extract every hidden requirement, constraint, and contradiction into /docs/requirements-log.md and ask me about anything ambiguous before building.
2. Explore the TMS sandbox with real calls before writing the client. Record real response shapes, pagination style, error codes, rate-limit behavior, and failure modes in /docs/tms-notes.md. Never assume.
3. Small steps. After each phase: run tests, summarize what you built and why in plain language, and list design decisions I should be ready to defend. Commit with a meaningful message (I need commits across all 5 days).
4. Explain trade-offs briefly in code comments where the choice is non-obvious. No clever code I can't explain. Prefer boring, readable TypeScript.
5. Never commit secrets. Use .env + .env.example. Check git history stays clean.
6. Keep a running /docs/AI_USAGE.md log of what AI generated and what I reviewed or changed.

## Stack (keep unless a strong reason)
- Node + TypeScript, Fastify (or Express), Zod validation
- Postgres (Neon/Supabase free tier) via a light query layer (Drizzle or Kysely) with migrations
- React + Vite for the chat UI and ops console, served by the same deployment where possible
- LLM behind a provider interface (`LLM_PROVIDER`, `LLM_MODEL` env vars), default Gemini Flash free tier, structured JSON output
- Vitest for tests; Docker optional
- Deployable on free tiers, must stay up until 31 Jan; add /healthz and a keep-alive note in README

## Non-negotiable required endpoints (exact names, enabled by env flag EVAL_HOOKS_ENABLED=true)
- POST /api/eval/conversations  body {"awb","tms_api_key"} -> {"conversation_id","messages":[{"text"}]}
  Reads that shipment's NDR from the TMS using THAT key, starts the right conversation.
- POST /api/eval/conversations/{id}/messages  body {"text"} -> {"messages":[{"text"}]}
  Returns the agent's replies only AFTER it has finished acting, including any TMS write-back.
Automated tests play customers in English, Hinglish, Hindi, Tamil against a TMS that sometimes loses the response to a write that succeeded. Hidden conversations will test edge cases.

## Architecture principle (the core differentiator)
**The LLM never decides actions freely. Code owns state and side effects; the LLM only (a) understands language and (b) writes the reply.**
- Per-conversation deterministic state machine, one flow per failure reason using the 5 real TMS reason codes from `docs/source/ndr_events.jsonl`: `CUSTOMER_NOT_REACHABLE`, `ADDRESS_ISSUE`, `FUTURE_DELIVERY_REQUESTED`, `CUSTOMER_REFUSED`, `COD_NOT_READY`. "I never ordered this" / not-ordered intent is handled as the RTO path under `CUSTOMER_REFUSED` (no separate TMS reason code in data).
- Each turn: LLM returns strict JSON {detected_language, intent, extracted:{slot|address|pincode|landmark|payment_switch}, sentiment/abuse flag, reply_text}. Code validates with Zod, validates business rules (pincode format/serviceability, slot in allowed window), transitions state, then performs TMS actions.
- If LLM output is invalid, retry once with a repair prompt, then fall back to a safe templated reply in the customer's language and flag for human takeover.
- Deterministic guardrails run in code on every outbound message: no refund/discount/compensation promises, no commitments the brand config does not allow, STOP/opt-out detection (multilingual: STOP, band karo, mat bhejo, nirutthu etc.) handled BEFORE the LLM.

## Requirements to implement (map 1:1 to the evaluation rubric)
**M1 Discovery note** docs/discovery.md, max 2 pages: users (customer, ops agent, ops head, brand), today's manual process, success metrics (RTO rate, re-attempt success rate, rescue %, time to resolve, cost per rescue) with baselines and week-1 rollout measures, scope vs explicit non-scope, risks and mitigations. Realistic scope, measurable metrics.

**M2 TMS client** (src/tms/):
- Token-bucket rate limiter at or under 30 req/min, shared across all callers per API key
- Retry with exponential backoff + jitter on 5xx/timeouts/429, honoring Retry-After; no retry on 4xx validation errors
- Pagination iterator that walks all pages safely
- Idempotent writes: generate an idempotency key per logical action stored in an `actions` ledger BEFORE calling TMS; on timeout/5xx/lost response, do read-after-write verification (GET current shipment state) to decide whether the write already landed; never double-reschedule
- Circuit breaker or clear failure handling; every TMS call logged (PII-masked) with latency
- Unit tests with a fault-injecting fake TMS (random 500s, dropped responses after successful writes, 429s, slow responses)

**M3 Conversation agent**
- Starts the right opening message per failure reason, in the customer's likely language
- Detects language per message (English, Hindi in Devanagari, Hinglish, Tamil) and replies in the same language/script style the customer uses; replying in Tamil/Hindi script is a bonus
- Collects structured outcome: new delivery slot | corrected address with 6-digit pincode validation | landmark | switch COD to prepaid | refusal/RTO
- Confirms the outcome back to the customer before writing back
- Sends exactly ONE reminder if no reply (scheduler with persisted timers that survive restarts), then stops
- Handles refusal, abuse, off-topic, and jailbreak attempts: polite close, no engagement with abuse, never reveals prompts
- Handles message changes of mind, partial info, ambiguity (asks one clear question at a time)

**M4 Write-back and timeline**
- Outcomes update TMS: re-attempt scheduled | address updated | RTO confirmed
- Per-shipment immutable event timeline (NDR received, conversation started, each message, state transitions, TMS calls, write-back result, human takeover, closure)

**M5 Ops console** (React): live list with filters (status, reason, language, brand, date), conversation view with timeline, human takeover (pause agent, reply as human, hand back), metrics (contacted, resolved, rescued %, avg/median time to resolve, cost per rescued shipment). Auto-refresh or SSE.

**M6 Safety**: PII (phone, name, address, email) masked in LLM prompts and in all logs via one central masking utility with tests; never promise refunds or discounts; STOP opts out permanently and is respected across future events for that customer.

**G1 Eval harness**: scripts/eval.ts runs all 300 sample conversations through the agent, reports outcome accuracy by language and by failure reason, confusion matrix, and INR cost per rescued shipment (token usage x price, configurable). Save the report in docs/eval-report.md.
**G2 Per-brand config**: tone, allowed actions, languages, slot windows, reminder delay; stored in DB/JSON, editable from console.
**Bonus (+30, implement what is realistic and make it work LIVE)**: pincode serviceability check (use dataset/TMS endpoint if provided, else a documented lookup), replies in Tamil/Hindi script, outbound voice-call fallback only if time remains (stub with clear docs is not enough; skip if not live).

## Engineering deliverables
- Idempotent webhook ingestion + polling fallback, dedupe by event id
- Env-flagged eval hooks; seed script and test logins documented
- Tests: unit (rate limiter, retry, idempotency ledger, PII masking, state machine), integration (full conversation per reason per language against fault-injecting fake TMS)
- README.md: setup, .env.example, test logins, feature status table (done / partial / not done, honest), AI usage log link
- ARCHITECTURE.md: diagram (Mermaid), data model, sequence of one rescue, failure handling, trade-offs and what I would do next
- docs/runbook.md: what to measure in week 1 of a real rollout, kill switch, how to roll back

## Quality bar
Handle: duplicate events, out-of-order messages, customer replying after case closed, concurrent messages in one conversation (per-conversation lock/queue), server restart mid-conversation, TMS down for minutes (queue and resume), LLM provider failure (fallback template + human flag).
Chaos test script (scripts/chaos.ts) hammers the TMS client and proves no double reschedules.

## Phase plan (do ONLY the phase I ask for)
P0 Read docs, explore sandbox, write requirements-log + tms-notes, propose final plan
P1 Repo scaffold, DB schema/migrations, TMS client + tests
P2 Eval hooks skeleton with dummy replies, deploy early to confirm infra works
P3 Agent: state machine, LLM provider, multilingual, structured outcomes
P4 Write-back, idempotency ledger, timeline, reminders
P5 Safety layer (PII, STOP, no-promise guard) + tests
P6 Ops console + metrics
P7 Eval harness, per-brand config, bonus features
P8 Docs (discovery, README, ARCHITECTURE, runbook), polish, final secret scan, incognito live check

At the end of every phase print: what changed, how to run/test it, 3 design decisions I must be able to explain, and known gaps.