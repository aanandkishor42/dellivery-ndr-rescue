# AI Usage (honest log)

## How AI was used

- **OpenCode** wrote most of the code under my direction (scaffolding, routes, state machine, TMS client, DB repo/migrations, tests, web UI, scripts). I used it iteratively: specify the behavior/constraints, generate code, run tests/builds, then fix.
- **Claude** was used as an advisor/reviewer (design review, bug hunting, checking safety/idempotency/PII assumptions, and suggesting test cases). It did not replace running the real tests.
- I used AI for boilerplate and speed, but I treated safety-critical behavior (STOP/opt-out, idempotency, PII masking, write-back verification) as review-required.

## Bugs AI-generated code had (caught by real-Postgres tests, PGlite tests, and reviews)

These were real issues caught during development/review:

- **Migration 006 BOM:** `006_p4_writeback.sql` had a UTF-8 BOM/encoding issue that broke migration parsing/running in the real Postgres path. Caught by running migrations/tests against real Postgres.
- **Migration 007 rename/DROP CONSTRAINT typo:** the opt-out registry migration had a rename/constraint typo (`DROP CONSTRAINT` / column-rename path) that would fail on real Postgres. Caught by real Postgres migration tests/review.
- **Placeholder mismatch in `listConversations`:** SQL parameter placeholders did not match the actual params in a query path, causing runtime SQL errors. Caught by PGlite/real-repo tests.
- **Reminder claim status:** reminder claiming/handling had a status bug (claimed/processed state not handled correctly), risking missed or mishandled reminders. Caught by tests/review of the reminder worker flow.
- **Address-on-file regex negation:** the address-on-file confirmation/negation logic used a regex/negation that could misclassify confirmations (accept/reject the wrong phrase). Caught by targeted unit tests/review.

(There were also smaller fixes from review/tests during iteration — e.g. language/script consistency, confirmation ambiguity, invalid-date handling at write time — which were fixed before the final state.)

## What I reviewed / changed myself

- Reviewed AI output against the problem constraints (no refund/discount promises, STOP never triggers RTO, idempotent write-backs, PII not logged, confirm before write).
- Required failing tests first for bug fixes, then re-ran targeted tests and the full suite/build.
- Checked migration SQL and ran real-repo/PGlite/route tests to catch issues that unit mocks missed.
- Inspected diffs for secrets/PII exposure (no `.env` values, no raw phone storage, masked logs/timeline, encrypted TMS key at rest).
- Made/accepted fixes for the bugs above and verified with `npm run build` and `npm test` (real output).

## Notes

- No `.env` secrets/values are recorded here (env var names only in docs).
- `docs/eval-report.md` is generated separately by the replay command; it is not hand-edited/generated in this docs change.
## Final UI and privacy pass (26 December)

- Claude rewrote the home, chat and ops pages (`web/src/App.jsx`, `web/src/styles.css`, `web/src/labels.js`) and moved ops masking into `src/ops/mask.ts`, with tests.
- That review found a real leak: the ops API returned the raw street address inside ledger rows, and unmasked text in list previews. A new route test failed on the old code and passes now.
- It also found that the chaos test used a fixed date that had passed, so it reported PASS with 0 bookings. It now uses a relative date and requires exactly 1.
- I then found, by testing the live chat by hand, that STOP was ignored after a booking, a handover or an ops takeover: the "already handled" check ran before the STOP check. Claude fixed it in `src/writeback/lateStop.ts`; 8 new tests failed on the old code and pass now.
- A final adversarial run found that the STOP rule missed common phrases ("don't message me", "मैसेज बंद करो") and wrongly fired on "near bus stop" and "kal mat bhejo". Claude rewrote it in `src/agent/optOutPhrases.ts`, with tests that include every official sample message.
- The state machine, TMS client and database code were not changed in this pass.
