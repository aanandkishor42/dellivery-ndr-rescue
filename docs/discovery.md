# Dellivery NDR Rescue — Discovery note

Sources: `docs/source/client_brief.md` [brief], `docs/source/kickoff_transcript.md` [kickoff], `docs/source/ndr_events.jsonl` (2,000 sample NDR rows) [data], and code actually built [built]. All counts below are exact counts from [data]; no other numbers are assumed.

## 1. Users and their jobs

- **Customer (COD recipient):** wants the failed delivery fixed in one short chat, in their language/script, with no spam and permanent STOP compliance [brief][kickoff]. `customer.preferred_language` in [data]: `hi` 675 (33.75%), `null` 613 (30.65%), `en` 452 (22.6%), `ta` 260 (13%). The desk reports Hinglish in Roman script from northern customers and Hindi script from older customers in UP and Bihar [kickoff].
- **Ops agent (40-person NDR desk, Gurugram):** currently calls from a spreadsheet; wants one screen of every conversation to jump in, take over, end abuse politely, and collect house number, landmark and a serviceable pincode [brief][kickoff].
- **Ops head:** wants rescued counts and cost per rescued shipment, and a finance story if cost exceeds INR 10; owns the 4-week RTO goal [kickoff][brief].
- **Brand / D2C seller:** pays INR 150–200 per RTO in two-way freight and leaves over RTO rates [brief]. Ten brands appear in [data] (largest: The Souled Store 232, Bombay Shaving Co 215, boAt 201, Lenskart Lite 201). Brands are billed if anyone promises discounts [kickoff].

## 2. Today's process and pain points

About **18% of COD shipments fail on the first attempt** (NDR) [brief]. The 40-person desk calls from a spreadsheet, **reaches about 35%**, usually after the courier already marked the shipment for return; each RTO costs the brand **INR 150–200** [brief]. [data] is 100% COD: `cod_amount` INR 199–1,649 (mean 926.25, median 899), `attempt_no` 985 on attempt 1 and 1,015 on attempt 2. Reason-code mix [data]: `CUSTOMER_NOT_REACHABLE` 757 (37.85%), `ADDRESS_ISSUE` 462 (23.1%), `FUTURE_DELIVERY_REQUESTED` 270 (13.5%), `CUSTOMER_REFUSED` 266 (13.3%), `COD_NOT_READY` 245 (12.25%). [data] has no contact, outcome or cost labels, so reach and rescue baselines cannot be computed from it.

Pain points: manual dialling misses the 30-minute contact window; wrong pincodes are rejected by TMS; retried writes risk double-booking a courier run [brief][kickoff]; abusive callers and "I never ordered this" need consistent handling [kickoff].

## 3. Success metrics

| Metric | Definition | Baseline | Target | Measurement here |
|---|---|---|---|---|
| **RTO rate** | Pilot-brand RTO shipments / pilot-brand cohort | **31%** on pilot brands [brief] | **below 24%** in 4 weeks [brief] | `actions_ledger` `rto` succeeded + `event_timeline` closures vs brand cohort (cohort import still needed) [built] |
| **Re-attempt success rate** | Delivered re-attempts / confirmed re-attempts | Unknown, to be measured in week 1 | **above 70%** in 4 weeks [brief] | Ledger `reattempt` succeeded joined with downstream delivery status; needs week-1 instrumentation [built] |
| **Rescue %** | Non-RTO fixes (slot, address, prepaid) / NDRs contacted | Unknown, to be measured in week 1 | None stated; set after week 1 | Ledger `succeeded` for `reattempt`, `address_update`, `prepaid` / conversations started; timeline audit [built] |
| **Time to resolve** | Failed attempt → confirmed outcome | Unknown, to be measured in week 1 | **median under 2 hours** [brief] | `conversations.created_at` → `resolved_at`, also vs `attempted_at` and ingestion [built] |
| **Cost per rescued shipment** | LLM + infra/TMS cost / rescued shipments | Unknown, to be measured in week 1 | **INR 10 or less**, else finance story [kickoff] | `agent_turns` tokens × configurable price / rescued count; reporting dashboard not built yet [built] |

## 4. Scope and explicit non-scope

**In scope (pilot):** chat rescue within 30 minutes for the five real reason codes; new slot (today to +3 days, no Sundays, morning/afternoon/evening), corrected address with serviceable pincode, COD-to-prepaid via TMS payment link, RTO on refusal/"never ordered", opt-out; TMS write-back, immutable timeline, one reminder then ops follow-up, human takeover, PII masking [brief][kickoff]. Built so far: Fastify API, TMS client (30 req/min limiter, retry, pagination, idempotency keys, read-after-write verification), Postgres migrations/repos, state machine + PII-masked Gemini JSON, eval hooks, ledger, timeline, reminder worker, NDR poller/webhook, encrypted TMS keys, tests [built].

**Non-scope:** WhatsApp Business API approval (chat UI is the pilot channel; no WhatsApp integration), voice calls, payment collection (only the TMS payment link), refunds/discounts/free delivery promises, multi-courier or multi-region rollout, model training, production auth hardening beyond demo needs [brief][kickoff].

## 5. Risks and mitigations (kick-off)

- **Unreliable webhook:** it "drops events sometimes", so also poll the paginated feed (50/page); dedupe by `(tenant_key, ndr_id)` [kickoff][built].
- **30 req/min/key limit:** one shared token-bucket limiter per key; polling defaults to 60s [kickoff][built].
- **TMS 500s / double reschedule:** a vendor retry once sent the same shipment twice to a courier. Mitigations: `Idempotency-Key` on every write, ledger row inserted before the call, retry 5xx/429 only, read-after-write verification on ambiguous responses, no blind resend when outcome is unknown, per-conversation lock [kickoff][built].
- **Language, script, abuse:** templates for `en`, `hi`, `hinglish`, `ta`; code owns state and validates dates/slots/pincodes (pincode endpoint before address write); abuse ends politely; "never ordered" takes RTO without arguing [kickoff][built].
- **PII and legal STOP:** no phone numbers or addresses in third-party AI logs; central masking in prompts/logs, TMS keys AES-256-GCM encrypted at rest [brief][kickoff][built]. STOP calls `/opt-out` only (never RTO). **Known gap:** `opt_outs` table exists for durable suppression but is not wired into repo/app yet [built].
- **Cost above INR 10:** token usage is recorded; ops head needs a finance story [kickoff].

## 6. Week-1 rollout plan

**Measure:** reach within 30 minutes of `attempted_at`, rescue %, pilot-cohort RTO rate, median time to resolve, INR per rescue, double-reschedule count, STOP compliance, PII-mask bypasses, TMS 5xx rate.

**Success criteria:** establish all unknown baselines; median resolution under 2 hours, re-attempt success trending above 70%, RTO trending from 31% toward below 24%, cost at or below INR 10 (or accepted finance story), zero double reschedules, zero messages after STOP, zero PII in third-party logs [brief][kickoff].

**Kill criteria:** any double reschedule, any message after STOP, any plaintext PII in LLM prompts/logs, any discount/refund promise, sustained TMS failures breaking the 30-minute contact window, or cost per rescue above INR 10 without finance approval. Before scaling brands, wire the durable opt-out registry and ship the ops console for takeover [kickoff][built].
