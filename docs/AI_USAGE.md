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