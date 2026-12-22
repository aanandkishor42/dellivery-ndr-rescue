# TMS sandbox notes (P0 exploration)

Explored: 2026-12-22 (from local env). Base URL: `https://d2fx6o52qv8n2b.cloudfront.net` (per `docs/source/README.md`). Docs page: `/`.

## 1) Auth / tenant provisioning

Request:
```http
POST /v1/sandbox/tenants
Content-Type: application/json
{"name":"ndr-rescue-p0-explore"}
```

Observed response (201-ish JSON body, 200/201 success):
```json
{"tenant_id":"<redacted>","api_key":"<redacted>","ndr_events":2000}
```

Notes:
- Key is used as `Authorization: Bearer <api_key>`.
- Each key gets its own copy of 2000 NDR events, with its own AWB and NDR id prefix and fresh attempt times (matches README).
- I created a throwaway sandbox key for exploration only; the actual value was redacted from this doc and was never committed. Real/eval keys must come from env/request.

## 2) Real response shapes

### GET `/v1/ndr?status=open&page=1&per_page=50`
Status: 200
```json
{
  "data": [
    {
      "ndr_id": "NDR95F400001",
      "awb": "DLV95F4100000",
      "brand": "Wakefit",
      "reason_code": "CUSTOMER_NOT_REACHABLE",
      "courier_remark": "Phone switched off, no answer at door",
      "attempt_no": 2,
      "attempted_at": "2026-12-18T22:20:44.595Z",
      "payment_mode": "COD",
      "cod_amount": 399,
      "customer": {"name":"Kavya Sharma","phone":"9167021521","preferred_language":null},
      "address": {"line1":"108, Civil Lines","city":"Mumbai","pincode":"400013"},
      "items": [{"sku":"SKU8413","name":"Kurta","qty":1}]
    }
  ],
  "page": 1,
  "per_page": 50,
  "total": 2000,
  "next_page": 2
}
```

Pagination observations:
- Envelope: `data`, `page`, `per_page`, `total`, `next_page`.
- `next_page` is an integer (2) when more pages exist; docs say `next_page null at the end` (not observed directly but consistent).
- Page 1 with `per_page=2` returned `total: 2003` after I created extra sandbox NDRs (total is dynamic per tenant).
- `status` query accepts `open|closed`.

### GET `/v1/ndr?awb=...` (single AWB)
Status: 200
```json
{"data":[{...same NDR fields..., "status":"open"}],"page":1,"per_page":1,"total":1,"next_page":null}
```

Important shape difference:
- List responses (`/v1/ndr?status=open&page=...`) did **not** include a `status` field on items in observed response.
- AWB lookup response **did** include `"status":"open"` / `"closed"` on the item.
- After reattempt/RTO, AWB lookup showed `"status":"closed"`.
- Do not assume list and lookup item shapes are identical; code should tolerate missing `status` in list items.

### GET `/v1/shipments/{awb}`
Status: 200
```json
{
  "awb":"DLV95F4100000",
  "brand":"Wakefit",
  "status":"NDR",
  "payment_mode":"COD",
  "cod_amount":399,
  "address":{"line1":"108, Civil Lines","city":"Mumbai","pincode":"400013"},
  "next_attempt":null,
  "opted_out":false,
  "timeline":[{"at":"2026-12-18T22:20:44.595Z","event":"DELIVERY_FAILED","detail":"CUSTOMER_NOT_REACHABLE"}]
}
```

Observed shipment status/timeline evolution:
- Initial: `status:"NDR"`, `next_attempt:null`, `opted_out:false`, timeline has `DELIVERY_FAILED`.
- After reattempt: `status:"REATTEMPT_SCHEDULED"`, `next_attempt:{date,slot}`, timeline appends `REATTEMPT_SCHEDULED` with detail like `"2026-12-23 morning: test"`.
- After RTO: `status:"RTO_CONFIRMED"`, timeline appends `RTO_CONFIRMED` with detail = reason.
- After opt-out: `status` remained `"NDR"`, `opted_out:true`, timeline appends `CUSTOMER_OPTED_OUT`.
- After payment-mode switch to prepaid: response returned `status:"PREPAID_PENDING"`, `payment_mode:"PREPAID_PENDING"`, `payment_link:"https://pay.dellivery.example/..."`.

### GET `/v1/pincodes/{pincode}`
Status: 200 (even for invalid/unknown; validity is in body)
```json
{"pincode":"560038","valid":true,"serviceable":true}
{"pincode":"999999","valid":true,"serviceable":false}
{"pincode":"12","valid":false,"serviceable":false}
```

### POST `/v1/sandbox/ndr` (test helper)
Status: 201
```json
{"ndr_id":"NDRSF842C087","awb":"DLVS9C0D14F2","brand":"Wakefit","reason_code":"CUSTOMER_NOT_REACHABLE","courier_remark":"Phone switched off, no answer at door","attempt_no":2,"attempted_at":"2026-12-22T05:55:48.247Z","payment_mode":"COD","cod_amount":399,"customer":{"name":"Test User","phone":"9167021521","preferred_language":"en"},"address":{"line1":"108, Civil Lines","city":"Mumbai","pincode":"400013"},"items":[{"sku":"SKU8413","name":"Kurta","qty":1}]}
```

### POST `/v1/shipments/{awb}/reattempt`
Request: `{"date":"YYYY-MM-DD","slot":"morning|afternoon|evening","note":"..."}`
Success (200):
```json
{"awb":"DLVS9C0D14F2","status":"REATTEMPT_SCHEDULED","next_attempt":{"date":"2026-12-23","slot":"morning"},"address":{"line1":"108, Civil Lines","city":"Mumbai","pincode":"400013"},"payment_mode":"COD","payment_link":null,"opted_out":false}
```

### POST `/v1/shipments/{awb}/address`
Request: `{"line1","landmark","city","pincode"}`
Success (200):
```json
{"awb":"DLVSA76EBDCE","status":"NDR","next_attempt":null,"address":{"line1":"Flat 302, Shanti Apartments","landmark":"SBI ATM","city":"Bengaluru","pincode":"560038"},"payment_mode":"COD","payment_link":null,"opted_out":false}
```
Note: address update response echoes updated address and keeps status `NDR` (did not close NDR in observed test).

### POST `/v1/shipments/{awb}/payment-mode`
Request: `{"mode":"prepaid"}`
Success (200):
```json
{"awb":"DLVS74F888E0","status":"NDR","next_attempt":null,"address":{...},"payment_mode":"PREPAID_PENDING","payment_link":"https://pay.dellivery.example/DLVS74F888E0","opted_out":false}
```

### POST `/v1/shipments/{awb}/rto`
Request: `{"reason":"customer_refused"}`
Success (200):
```json
{"awb":"DLVSD6ABFF44","status":"RTO_CONFIRMED","next_attempt":null,"address":{...},"payment_mode":"COD","payment_link":null,"opted_out":false}
```

### POST `/v1/shipments/{awb}/opt-out`
Request: `{}`
Success (200):
```json
{"awb":"DLVSD9FB29C8","status":"NDR","next_attempt":null,"address":{...},"payment_mode":"COD","payment_link":null,"opted_out":true}
```

### POST `/v1/webhooks`
Request: `{"url":"https://example.com/webhook"}`
Success (200): `{"url":"https://example.com/webhook"}`

## 3) Error shapes / status codes observed

- `500` flaky: `{"error":{"code":"INTERNAL","message":"Upstream timeout"}}` (seen multiple times on normal GETs).
- `401` missing/bad auth: `{"error":{"code":"UNAUTHORIZED","message":"Missing or invalid API key"}}`.
- `404` missing shipment: `{"error":{"code":"NOT_FOUND","message":"No such shipment"}}`.
- `422` bad reattempt date: `{"error":{"code":"BAD_DATE","message":"date must be between 2026-12-22 and 2026-12-25"}}`.
- `422` bad slot: `{"error":{"code":"BAD_SLOT","message":"slot must be morning, afternoon or evening"}}`.
- `422` unserviceable pincode on address write: `{"error":{"code":"NOT_SERVICEABLE","message":"We do not deliver to this pincode"}}`.
- `422` bad pincode format on address write: `{"error":{"code":"BAD_PINCODE","message":"pincode must be 6 digits"}}`.
- `429` rate limited: `{"error":{"code":"RATE_LIMITED","message":"Too many requests"}}` with `retry-after: 6` header.

Error envelope is consistent: `{"error":{"code":"...","message":"..."}}`.

## 4) Idempotency / double-reschedule findings (critical)

- Reattempt WITH `Idempotency-Key: test-idem-001` succeeded (200). Repeating the exact same request with the same key returned the same 200 response (deduped by TMS).
- Reattempt with a DIFFERENT idempotency key but different payload (`date/slot` changed) also succeeded and **changed `next_attempt`**. TMS accepted a second reschedule.
- Reattempt WITHOUT `Idempotency-Key` twice (same payload) succeeded twice and produced **two** `REATTEMPT_SCHEDULED` timeline entries:
  - `2026-12-22T05:57:32.156Z REATTEMPT_SCHEDULED "2026-12-23 morning: no idem 1"`
  - `2026-12-22T05:57:32.716Z REATTEMPT_SCHEDULED "2026-12-23 morning: no idem 2"`
- This confirms Karan's warning: no key => no dedupe; retrying writes can double-book courier runs.

Design implication (for P1/P4): generate idempotency key per logical action in our `actions` ledger BEFORE calling TMS; always send it; on timeout/5xx/lost response, do read-after-write verification (GET shipment) before retrying with a new key. Never create a new logical action key for the same intended outcome on ambiguous failure.

## 5) Re-attempt date rule (confirmed)

Sandbox "today" was 2026-12-22 (IST window observed from error). Real calls:
- `2026-12-22` (today) accepted.
- `2026-12-25` (+3 days) accepted.
- `2026-12-26` (+4 days) rejected with `BAD_DATE` and message `"date must be between 2026-12-22 and 2026-12-25"`.
- `2026-12-21` (past) rejected with same `BAD_DATE`.
- "Not Sunday" could not be triggered because 2026-12-22..25 window contained no Sunday; rule is still documented and must be enforced in code (and by TMS).

Slots accepted: `morning|afternoon|evening`. Invalid slot (`night`) => 422 `BAD_SLOT`.

## 6) Rate limit / flakiness observed

- 30 req/min per key (docs). In a burst I got `429` at ~19th request of that burst (after prior calls in same minute), with header `retry-after: 6` and body `RATE_LIMITED`.
- Flaky 500 `INTERNAL/Upstream timeout` observed intermittently on normal read endpoints (including `/v1/ndr` and `/v1/ndr?awb=...`). Client must retry 5xx with backoff+jitter and respect Retry-After on 429.
- No `X-RateLimit-*` headers observed; only `retry-after` on 429.

## 7) Other behaviors relevant to design

- NDR becomes `status:"closed"` (AWB lookup) after reattempt and after RTO. Address-only update and opt-out left NDR open in observed checks (payment-mode closure not confirmed due to sandbox 500 during check).
- Webhook registration endpoint exists and accepted a URL.
- TMS sandbox can create fresh NDRs via `POST /v1/sandbox/ndr` (useful for local integration tests / manual QA).
- `payment_link` is returned by TMS on prepaid switch; agent can share it as an operational link (no discount/promise language).
- Opt-out is a shipment-level flag (`opted_out:true`) and also a timeline event; we still need our own durable customer-level opt-out registry because "never message them again" applies across future events.

## 8) Gaps / not yet observed

- Did not observe a successful 5xx-after-successful-write (lost response) case; AGENTS says eval TMS may do this. Must simulate in fault-injecting fake TMS.
- Did not observe 429 `X-RateLimit-*` headers (none seen).
- Did not observe webhook delivery payload (only registration).
- Did not confirm Sunday rejection inside a window containing Sunday (calendar-dependent).
- Did not confirm payment-mode switch effect on NDR open/closed status due to sandbox flakiness.