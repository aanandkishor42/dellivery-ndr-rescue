# Runbook (week 1 rollout)

## Week-1 rollout measurements

Track daily (from `/api/ops/metrics` and DB/timeline where needed):

| Metric | How / target |
|---|---|
| Contact rate within 30 minutes of `attempted_at` | `GET /api/ops/metrics` -> `contactRateWithin30MinPct` (also see `medianAttemptToCreateDelayMinutes`). Definition: share of conversations whose `created_at` is within 30 minutes after the NDR `attempted_at`. **Only rows with `attempted_at` present can qualify; sandbox NDR dates are historical, so treat as indicative.** |
| Rescue % | `rescuedCount / contacted` (`rescuedPct`). Rescued = conversation with a succeeded `actions_ledger` row for `reattempt`, `address_update`, or `prepaid`. |
| Time to resolve | `avgTimeToResolveMinutes` / `medianTimeToResolveMinutes` (resolved conversations only). |
| Cost per rescued shipment vs INR 10 | `costPerRescuedShipmentInr` (requires `LLM_PRICE_INPUT_PER_M` + `LLM_PRICE_OUTPUT_PER_M`). Compare to INR 10 target. Also watch `tokenUsage` / `totalCostInr`. |
| Double-reschedule count | Must be **0**. Check `actions_ledger` for duplicate succeeded reattempts per conversation/AWB (should be prevented by unique logical action + idempotency). |
| Messages after STOP | Must be **0**. Verify no agent/customer-facing message sent after opt-out; `opt_outs` row exists; conversation status `opted_out`. |
| PII in logs | Must be **0**. Spot-check logs/timeline/tms_call_logs for raw phone/full address/secrets/API keys; prompts/responses must not be logged. |

## Kill criteria (pause rollout / escalate)

- Any double-reschedule (same shipment rescheduled twice) or any write without confirmation.
- Any message sent after STOP/opt-out, or any STOP routed to RTO.
- Any PII/secret leak in logs, timeline, or ops UI.
- `unknown` write-backs accumulating (ambiguous TMS writes not resolving) or rising handover rate.
- LLM failures causing bad customer replies (wrong language, promises refund/discount, unsafe instruction).
- TMS 5xx/429 spike causing backlog or repeated ambiguous outcomes.
- DB unavailable / migrations failing / health check failing.

## Kill switch

There is **no single global "agent off" env flag** in code. Use these controls:

- **Disable eval hooks:** set `EVAL_HOOKS_ENABLED=false` (or unset) and redeploy/restart → `/api/eval/*` returns 404.
- **Disable NDR webhook ingestion:** unset `NDR_WEBHOOK_SECRET` (endpoint returns 503 "not configured"). Rotate/remove the caller secret.
- **Disable NDR poller:** unset `NDR_POLL_TENANT_API_KEY` and restart → poller does not start.
- **Stop new traffic / full stop:** scale the Render service to 0 or suspend deploy. `/chat` and `/ops` will be unavailable (acceptable for an incident).
- **Pause a specific conversation:** Ops console Takeover (or `POST /api/ops/conversations/:id/takeover`) sets `ops_paused`/handed-over so the agent does not reply.
- **LLM outage mitigation:** remove/blank `LLM_MODEL`/keys to force fallback/handover behavior (conservative) — only if acceptable; otherwise fix provider config. Do not put secrets in logs.

## Rollback steps

- **App rollback (Render):** redeploy the previous known-good Render deploy/image. Confirm `/healthz` returns 200 and ops login works.
- **Config rollback:** revert env var changes in Render dashboard (names only in docs; values never committed).
- **Migrations:** migrations are **additive/forward-only** (`npm run migrate:down` does not roll back). Do not drop columns/tables during incident. If a migration caused issues, restore DB from Neon backup/point-in-time recovery and redeploy a compatible app version.
- **Bad code path:** disable the triggering input path (eval hooks / webhook / poller) first, then rollback app.

## Rotate secrets

(Names only; never record values in git/docs/chat.)

| Secret | Rotation notes |
|---|---|
| `GEMINI_API_KEY` | Rotate in provider console, update Render env, restart. Verify LLM calls. |
| `NDR_WEBHOOK_SECRET` | Update sender and Render env together; endpoint refuses when unset. |
| `OPS_SESSION_SECRET` | Rotate to invalidate existing ops sessions; users must log in again. Must remain >= 32 chars. |
| `OPS_PASSWORD` | Rotate in Render env; update submission note/operator. |
| `NDR_POLL_TENANT_API_KEY` | Rotate in TMS sandbox; update env. Poller uses it server-side only. |
| `TMS_KEY_ENCRYPTION_SECRET` | **Sensitive:** existing `conversations.tms_key_encrypted` values depend on it. No in-repo rotation tool. To rotate safely: maintenance window, re-encrypt stored keys with a migration/script (not built), then deploy. Do not rotate blindly. |
| `OPT_OUT_HASH_SECRET` | **Sensitive:** opt-out hashes depend on it. Rotating changes hashes and breaks existing opt-out lookups. Do not rotate without a migration plan. |
| `DATABASE_URL` | Update Neon connection string; restart; verify `/healthz` and migrations. |

## Daily health checks

- `GET /healthz` returns `{ ok: true, db: "ok" }`.
- Render logs: no spikes in 5xx, no secret/PII leaks, no repeated TMS ambiguous/writeback_unknown storms.
- Ops metrics: contact/rescue/time/cost look sane; handover count not spiking.
- Ledger sanity: no succeeded double-reschedules; unknown rows reviewed.
- Opt-out sanity: STOP cases show `opted_out` and no messages after STOP.
- Reminder sanity: no stuck due reminders; no reminders sent to opted-out/paused/resolved conversations.
- Webhook/poller: ingestion counts/dedupes as expected (if enabled).
- Build/tests green on latest main before deploy (`npm run build`, `npm test`).