# Dellivery NDR Rescue — Discovery note

Sources: client brief [brief], kickoff transcript [kickoff], ndr_events.jsonl (2,000 rows) [data], code [built]; dataset counts are exact counts from [data].

## 1. Users and their jobs

- **Customer (COD recipient):** wants the failed delivery fixed in one short chat, in their language/script, no spam, and permanent STOP compliance [brief][kickoff]. 30.65% of rows have `preferred_language` null and the data never says Hinglish, so language is detected per message. The desk reports Hinglish in Roman script from northern customers and Hindi script from older customers in UP and Bihar [kickoff].
- **Ops agent (40-person NDR desk, Gurugram):** calls from a spreadsheet; wants one screen of every conversation to take over, end abuse politely, and collect house number, landmark and serviceable pincode [brief][kickoff].
- **Ops head:** wants rescued counts and cost per rescued shipment, plus a finance story if cost exceeds INR 10; owns the 4-week RTO goal [kickoff][brief].
- **Brand / D2C seller:** pays INR 150–200 per RTO in two-way freight and leaves over RTO rates [brief]; ten brands appear in [data]. Brands are not billed for discounts by Dellivery [brief]; a brand once billed Dellivery for a discount that a desk agent had offered 10% off to save an RTO [kickoff].

## 2. Today's process and pain points

About **18% of COD shipments fail on the first attempt** (NDR) [brief]. The 40-person desk calls from a spreadsheet, **reaches about 35%**; each RTO costs the brand **INR 150–200** [brief]. [data] has no contact, outcome or cost labels, so reach and rescue baselines cannot be computed from it.

Pain points: manual dialling misses the 30-minute window; wrong pincodes rejected by TMS; retried writes risk double-booking [brief][kickoff]; abusive callers and "I never ordered this" need consistent handling [kickoff].

## 3. Success metrics

| Metric | Definition | Baseline | Target | Measurement here |
|---|---|---|---|---|
| **Contact rate within 30 minutes** | Conversations started within 30 minutes of `attempted_at` | **35%** [brief] | set after week 1 | Conversations started within 30 minutes of `attempted_at` [built] |
| **RTO rate** | Pilot-brand RTO shipments / cohort | **31%** [brief] | **below 24%** in 4 weeks [brief] | `rto` succeeded in ledger + timeline closures vs cohort [built] |
| **Re-attempt success rate** | Delivered re-attempts / confirmed re-attempts | Unknown, to be measured in week 1 | **above 70%** in 4 weeks [brief] | Ledger `reattempt` succeeded joined with downstream delivery status [built] |
| **Rescue %** | Non-RTO fixes (slot, address, prepaid) / NDRs contacted | Unknown, to be measured in week 1 | None stated; set after week 1 | Ledger `succeeded` for `reattempt`, `address_update`, `prepaid` / conversations started [built] |
| **Time to resolve** | Failed attempt → confirmed outcome | Unknown, to be measured in week 1 | **median under 2 hours** [brief] | `conversations.created_at` → `resolved_at` [built] |
| **Cost per rescued shipment** | LLM + infra/TMS cost / rescued shipments | Unknown, to be measured in week 1 | **INR 10 or less**, else finance story [kickoff] | `agent_turns` tokens × price / rescued count [built] |

## 4. Scope and explicit non-scope

**In scope (pilot):** chat rescue within 30 minutes for the five reason codes; new slot (today to +3 days, no Sundays, morning/afternoon/evening), corrected address with serviceable pincode, COD-to-prepaid via TMS payment link, RTO on refusal/"never ordered", opt-out; TMS write-back, immutable timeline, one reminder then ops follow-up, human takeover, PII masking [brief][kickoff].

**Non-scope:** WhatsApp Business API approval (chat UI is the pilot channel; no WhatsApp integration), voice calls, payment collection (only the TMS payment link), refunds/discounts/free delivery promises, multi-courier or multi-region rollout, model training, production auth hardening beyond demo needs [brief][kickoff].

## 5. Risks and mitigations (kick-off)

- **Unreliable webhook:** it "drops events sometimes", so also poll the paginated feed (50/page); dedupe by `(tenant_key, ndr_id)` [kickoff][built].
- **30 req/min/key limit:** one shared token-bucket limiter per key [kickoff][built].
- **TMS 500s / double reschedule:** a vendor retry once sent the same shipment twice to a courier. Mitigations: `Idempotency-Key` on every write, ledger row before the call, retry 5xx/429 only, verify ambiguous responses, no blind resend, per-conversation lock [kickoff][built].
- **Language, script, abuse:** templates for `en`, `hi`, `hinglish`, `ta`; code owns state and validates dates/slots/pincodes (pincode endpoint before address write); abuse ends politely; "never ordered" takes RTO without arguing [kickoff][built].
- **PII and legal STOP:** no phone numbers or addresses in third-party AI logs; prompts/logs centrally masked; TMS keys AES-256-GCM at rest [brief][kickoff][built]. STOP calls `/opt-out` only (never RTO) and inserts a registry row storing an HMAC-SHA256 hash (keyed by `OPT_OUT_HASH_SECRET`, no raw phone); the conversation is marked `opted_out` with an `opt_out` timeline event, and all replies, openings, reminders and NDR ingestion for that customer are suppressed; TMS shipments with `opted_out=true` are treated the same [kickoff][built].
- **Cost above INR 10:** token usage is recorded; ops head needs a finance story [kickoff].

## 6. Week-1 rollout plan

**Measure:** reach within 30 minutes, rescue %, pilot-cohort RTO, median resolution, INR per rescue, double reschedules, STOP compliance, PII-mask bypasses, TMS 5xx rate.

**Success criteria:** establish unknown baselines; median resolution under 2 hours; re-attempt success above 70%; RTO from 31% toward below 24%; cost at or below INR 10 (or finance story); zero double reschedules, zero messages after STOP, zero PII in third-party logs [brief][kickoff].

**Kill criteria:** any double reschedule, any message after STOP, any plaintext PII in LLM prompts/logs, any discount/refund promise, sustained TMS failures breaking the 30-minute window, or cost per rescue above INR 10 without finance approval; before scaling brands, ship the ops console for takeover [kickoff][built].
