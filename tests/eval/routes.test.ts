import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { loadEnv } from "../../src/env.js";
import { InMemoryRepo } from "../../src/db/memoryRepo.js";
import { TmsClientRegistry } from "../../src/tms/registry.js";
import { loadConversationTmsKey } from "../../src/lib/tmsKeyStore.js";
import { FakeTmsServer } from "../helpers/fakeTms.js";

export const TEST_ENCRYPTION_SECRET = "test-only-encryption-secret-32chars";

function testEnv(evalEnabled = true) {
  return loadEnv({
    DATABASE_URL: "postgresql://user:password@localhost:5432/ndr_rescue",
    TMS_KEY_ENCRYPTION_SECRET: TEST_ENCRYPTION_SECRET,
    EVAL_HOOKS_ENABLED: String(evalEnabled),
    LOG_LEVEL: "error",
  });
}

describe("eval endpoints", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function setup(evalEnabled = true) {
    const fake = new FakeTmsServer();
    const baseUrl = await fake.start();
    const repo = new InMemoryRepo();
    const tmsRegistry = new TmsClientRegistry({
      baseUrl,
      maxPerMinute: 1000,
      sleep: async () => {},
    });
    const app = buildApp({
      env: testEnv(evalEnabled),
      repo,
      tmsRegistry,
      logger: false,
    });
    await app.ready();

    cleanups.push(async () => {
      await app.close();
      await fake.stop();
    });

    return { fake, repo, app };
  }

  it("returns 404 when EVAL_HOOKS_ENABLED is false", async () => {
    const { app } = await setup(false);
    const res = await app.inject({
      method: "POST",
      url: "/api/eval/conversations",
      payload: { awb: "A1", tms_api_key: "k1" },
    });
    expect(res.statusCode).toBe(404);
  });

  it("starts a fresh conversation per request with reason/language-specific opening", async () => {
    const { app, fake, repo } = await setup();
    fake.validApiKey = "tms_test_key_1";
    fake.seedNdr({
      ndr_id: "NDR1",
      awb: "A1",
      brand: "Wakefit",
      reason_code: "ADDRESS_ISSUE",
      customer: { name: "Kavya", phone: "9167021521", preferred_language: "ta" },
    });

    const body = { awb: "A1", tms_api_key: "tms_test_key_1" };
    const r1 = await app.inject({ method: "POST", url: "/api/eval/conversations", payload: body });
    expect(r1.statusCode).toBe(200);
    const j1 = r1.json();
    expect(typeof j1.conversation_id).toBe("string");
    expect(Array.isArray(j1.messages)).toBe(true);
    expect(j1.messages.length).toBe(1);
    expect(j1.messages[0].text).toContain("முகவரி"); // Tamil script

    const r2 = await app.inject({ method: "POST", url: "/api/eval/conversations", payload: body });
    expect(r2.statusCode).toBe(200);
    const j2 = r2.json();
    expect(j2.conversation_id).not.toBe(j1.conversation_id); // always fresh
    expect(repo.conversations.size).toBe(2);

    // Encrypted key stored per conversation; plaintext never stored or returned.
    const cipher1 = await repo.getEncryptedTmsKey(j1.conversation_id);
    const cipher2 = await repo.getEncryptedTmsKey(j2.conversation_id);
    expect(cipher1).toMatch(/^v1:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/);
    expect(cipher1).not.toContain(body.tms_api_key);
    expect(cipher1).not.toBe(cipher2); // random IV per record
    expect(r1.body).not.toContain(body.tms_api_key);
    expect(await loadConversationTmsKey(repo, j1.conversation_id, TEST_ENCRYPTION_SECRET)).toBe(
      body.tms_api_key,
    );
  });

  it("opens correct language/reason templates for all 5 reason codes and 4 languages", async () => {
    const { app, fake, repo } = await setup();
    const reasons = [
      "CUSTOMER_NOT_REACHABLE",
      "ADDRESS_ISSUE",
      "FUTURE_DELIVERY_REQUESTED",
      "CUSTOMER_REFUSED",
      "COD_NOT_READY",
    ];
    const langs = ["en", "hi", "hinglish", "ta"];

    for (const reason of reasons) {
      for (const lang of langs) {
        const awb = `${reason}-${lang}`;
        fake.seedNdr({
          ndr_id: `NDR-${awb}`,
          awb,
          brand: "Wakefit",
          reason_code: reason,
          customer: { name: "Test", preferred_language: lang },
        });
        const res = await app.inject({
          method: "POST",
          url: "/api/eval/conversations",
          payload: { awb, tms_api_key: "k1" },
        });
        expect(res.statusCode).toBe(200);
        const j = res.json();
        expect(j.messages[0].text.length).toBeGreaterThan(20);
      }
    }
    expect(repo.conversations.size).toBe(20);
  });

  it("persists customer message and returns placeholder reply", async () => {
    const { app, fake, repo } = await setup();
    fake.seedNdr({
      ndr_id: "NDR2",
      awb: "A2",
      brand: "Plum",
      reason_code: "COD_NOT_READY",
      customer: { name: "Lakshmi", preferred_language: "hi" },
    });
    const start = await app.inject({
      method: "POST",
      url: "/api/eval/conversations",
      payload: { awb: "A2", tms_api_key: "k" },
    });
    const { conversation_id } = start.json();

    const res = await app.inject({
      method: "POST",
      url: `/api/eval/conversations/${conversation_id}/messages`,
      payload: { text: "ऑनलाइन भुगतान कर सकता हूँ?" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(Array.isArray(body.messages)).toBe(true);
    expect(body.messages.length).toBe(1);
    expect(body.messages[0].text).toContain("संदेश");

    const msgs = await repo.listMessages(conversation_id);
    expect(msgs.map((m) => m.role)).toEqual(["agent", "customer", "agent"]);
    expect(msgs[1].text).toBe("ऑनलाइन भुगतान कर सकता हूँ?");
  });

  it("returns clear JSON errors for bad body, unknown conversation, TMS 401/404, TMS down", async () => {
    const { app, fake } = await setup();
    fake.validApiKey = "good-key";

    const badBody = await app.inject({
      method: "POST",
      url: "/api/eval/conversations",
      payload: { awb: "A1" },
    });
    expect(badBody.statusCode).toBe(400);
    expect(badBody.json().error.code).toBe("BAD_BODY");

    const badMsgBody = await app.inject({
      method: "POST",
      url: "/api/eval/conversations/unknown/messages",
      payload: {},
    });
    expect(badMsgBody.statusCode).toBe(400);

    const unknownConv = await app.inject({
      method: "POST",
      url: "/api/eval/conversations/does-not-exist/messages",
      payload: { text: "hello" },
    });
    expect(unknownConv.statusCode).toBe(404);
    expect(unknownConv.json().error.code).toBe("CONVERSATION_NOT_FOUND");

    const tms401 = await app.inject({
      method: "POST",
      url: "/api/eval/conversations",
      payload: { awb: "A1", tms_api_key: "wrong-key" },
    });
    expect(tms401.statusCode).toBe(401);
    expect(tms401.json().error.code).toBe("TMS_UNAUTHORIZED");

    const tms404 = await app.inject({
      method: "POST",
      url: "/api/eval/conversations",
      payload: { awb: "NOT_SEEDED", tms_api_key: "good-key" },
    });
    expect(tms404.statusCode).toBe(404);
    expect(tms404.json().error.code).toBe("NDR_NOT_FOUND");

    fake.setFault("GET", "/v1/ndr?awb=TMS_DOWN", { status500: true });
    const tmsDown = await app.inject({
      method: "POST",
      url: "/api/eval/conversations",
      payload: { awb: "TMS_DOWN", tms_api_key: "good-key" },
    });
    expect(tmsDown.statusCode).toBe(502);
    expect(tmsDown.json().error.code).toBe("TMS_UNAVAILABLE");
    // No key/stack leaked
    expect(tmsDown.body).not.toContain("good-key");
    expect(tmsDown.body).not.toContain("at ");
  });

  it("healthz checks database", async () => {
    const { app, repo } = await setup();
    const ok = await app.inject({ method: "GET", url: "/healthz" });
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toMatchObject({ ok: true, db: "ok" });

    repo.dbHealthy = false;
    const bad = await app.inject({ method: "GET", url: "/healthz" });
    expect(bad.statusCode).toBe(503);
    expect(bad.json()).toMatchObject({ ok: false, db: "down" });
  });
});
