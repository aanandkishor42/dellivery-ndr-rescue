import { describe, expect, it } from "vitest";
import { InMemoryRepo } from "../../src/db/memoryRepo.js";
import { ingestNdrItems } from "../../src/ingestion/ndr.js";
import { buildApp } from "../../src/app.js";
import { loadEnv } from "../../src/env.js";

const TEST_ENCRYPTION_SECRET = "test-only-encryption-secret-32chars";

function baseEnv(overrides: Record<string, string> = {}) {
  return loadEnv({
    DATABASE_URL: "postgresql://user:password@localhost:5432/ndr_rescue",
    TMS_KEY_ENCRYPTION_SECRET: TEST_ENCRYPTION_SECRET,
    OPT_OUT_HASH_SECRET: "test-only-opt-out-hash-secret-32chars",
    LOG_LEVEL: "error",
    ...overrides,
  });
}

describe("P4 NDR ingestion", () => {
  it("dedupes by tenant + NDR event id", async () => {
    const repo = new InMemoryRepo();
    const items = [
      { ndr_id: "N1", awb: "A1", brand: "Plum", reason_code: "ADDRESS_ISSUE" },
      { ndr_id: "N1", awb: "A1", brand: "Plum", reason_code: "ADDRESS_ISSUE" },
      { ndr_id: "N2", awb: "A2", brand: "Plum", reason_code: "COD_NOT_READY" },
    ] as any;
    const r1 = await ingestNdrItems(repo, "tenant-key-1", items, "webhook");
    expect(r1).toEqual({ inserted: 2, deduped: 1 });
    const r2 = await ingestNdrItems(repo, "tenant-key-1", [items[0]], "poll");
    expect(r2).toEqual({ inserted: 0, deduped: 1 });
  });

  it("webhook refuses when secret is not configured", async () => {
    const app = buildApp({ env: baseEnv({ NDR_POLL_TENANT_API_KEY: "tenant-key-1" }), repo: new InMemoryRepo(), logger: false });
    await app.ready();
    const res = await app.inject({
      method: "POST",
      url: "/api/ndr/webhook",
      payload: { ndr_id: "N1", awb: "A1", brand: "Plum", reason_code: "ADDRESS_ISSUE" },
    });
    expect(res.statusCode).toBe(503);
    expect(res.json().error.code).toBe("INGESTION_NOT_CONFIGURED");
    await app.close();
  });

  it("webhook rejects wrong secret and accepts correct secret", async () => {
    const app = buildApp({
      env: baseEnv({ NDR_WEBHOOK_SECRET: "topsecret", NDR_POLL_TENANT_API_KEY: "tenant-key-1" }),
      repo: new InMemoryRepo(),
      logger: false,
    });
    await app.ready();

    const wrong = await app.inject({
      method: "POST",
      url: "/api/ndr/webhook",
      headers: { "x-ndr-webhook-secret": "wrong" },
      payload: { ndr_id: "N10", awb: "A10", brand: "Plum", reason_code: "ADDRESS_ISSUE" },
    });
    expect(wrong.statusCode).toBe(401);

    const missing = await app.inject({
      method: "POST",
      url: "/api/ndr/webhook",
      payload: { ndr_id: "N11", awb: "A11", brand: "Plum", reason_code: "ADDRESS_ISSUE" },
    });
    expect(missing.statusCode).toBe(401);

    const ok = await app.inject({
      method: "POST",
      url: "/api/ndr/webhook",
      headers: { "x-ndr-webhook-secret": "topsecret" },
      payload: { ndr_id: "N12", awb: "A12", brand: "Plum", reason_code: "ADDRESS_ISSUE" },
    });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ ok: true, inserted: 1, deduped: 0 });
    await app.close();
  });
});
