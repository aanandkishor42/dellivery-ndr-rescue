import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadEnv } from "../../src/env.js";
import { InMemoryRepo } from "../../src/db/memoryRepo.js";
import { TmsClientRegistry } from "../../src/tms/registry.js";
import { FakeTmsServer } from "../helpers/fakeTms.js";

const TEST_ENCRYPTION_SECRET = "test-only-encryption-secret-32chars";

describe("chat endpoints", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

  async function setup() {
    const fake = new FakeTmsServer();
    const baseUrl = await fake.start();
    const repo = new InMemoryRepo();
    const tmsRegistry = new TmsClientRegistry({ baseUrl, maxPerMinute: 1000, sleep: async () => {} });
    const app = buildApp({
      env: loadEnv({
        DATABASE_URL: "postgresql://user:password@localhost:5432/ndr_rescue",
        TMS_BASE_URL: baseUrl,
        TMS_KEY_ENCRYPTION_SECRET: TEST_ENCRYPTION_SECRET,
        OPT_OUT_HASH_SECRET: "test-only-opt-out-hash-secret-32chars",
        EVAL_HOOKS_ENABLED: "true",
        LOG_LEVEL: "error",
      }),
      repo,
      tmsRegistry,
      logger: false,
    });
    await app.ready();
    cleanups.push(async () => { await app.close(); await fake.stop(); });
    return { fake, repo, app, baseUrl };
  }

  it("creates a demo session (server-side tenant) and lists NDRs without exposing api key", async () => {
    const { app, fake } = await setup();
    fake.validApiKey = "tms_test_key_1";
    fake.seedNdr({ ndr_id: "N1", awb: "A1", brand: "Wakefit", reason_code: "ADDRESS_ISSUE", customer: { name: "Kavya", phone: "9167021521", preferred_language: "en" } });
    const res = await app.inject({ method: "POST", url: "/api/chat/demo/session", payload: {} });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(typeof body.demoSessionId).toBe("string");
    expect(Array.isArray(body.ndrs)).toBe(true);
    expect(body.ndrs[0].awb).toBe("A1");
    expect(JSON.stringify(body)).not.toContain("tms_test_key_1");
  });

  it("starts a demo conversation and lists/sends messages", async () => {
    const { app, fake, repo } = await setup();
    fake.validApiKey = "tms_test_key_1";
    const attemptedAt = "2026-12-24T09:00:00.000Z";
    fake.seedNdr({ ndr_id: "N1", awb: "A1", brand: "Wakefit", reason_code: "COD_NOT_READY", attempted_at: attemptedAt, customer: { name: "Kavya", phone: "9167021521", preferred_language: "en" } });
    const session = await app.inject({ method: "POST", url: "/api/chat/demo/session", payload: {} });
    const sid = session.json().demoSessionId;

    const start = await app.inject({ method: "POST", url: "/api/chat/demo/conversations", payload: { demoSessionId: sid, awb: "A1" } });
    expect(start.statusCode).toBe(200);
    const started = start.json();
    expect(typeof started.conversation_id).toBe("string");
    expect(started.messages.length).toBe(1);
    expect((await repo.getConversation(started.conversation_id))?.attemptedAt).toBe(attemptedAt);

    const list = await app.inject({ method: "GET", url: `/api/chat/conversations/${started.conversation_id}/messages` });
    expect(list.statusCode).toBe(200);
    expect(list.json().messages.length).toBeGreaterThanOrEqual(1);

    const msg = await app.inject({ method: "POST", url: `/api/chat/conversations/${started.conversation_id}/messages`, payload: { text: "I will pay cash on delivery" } });
    expect(msg.statusCode).toBe(200);
    expect(Array.isArray(msg.json().messages)).toBe(true);
  });

  it("returns 404 for unknown demo session", async () => {
    const { app } = await setup();
    const res = await app.inject({ method: "POST", url: "/api/chat/demo/conversations", payload: { demoSessionId: "nope", awb: "A1" } });
    expect(res.statusCode).toBe(404);
  });
});
