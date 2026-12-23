import { afterEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { buildApp } from "../../src/app.js";
import { loadEnv } from "../../src/env.js";
import { InMemoryRepo } from "../../src/db/memoryRepo.js";
import { TmsClientRegistry } from "../../src/tms/registry.js";
import { loadConversationTmsKey } from "../../src/lib/tmsKeyStore.js";
import { AgentLlmClient } from "../../src/agent/llmClient.js";
import type { AgentDeps } from "../../src/agent/stateMachine.js";
import { FakeLlmProvider, llmJson } from "../helpers/fakeLlm.js";
import { FakeTmsServer } from "../helpers/fakeTms.js";

export const TEST_ENCRYPTION_SECRET = "test-only-encryption-secret-32chars";

function testEnv(evalEnabled = true) {
  return loadEnv({
    DATABASE_URL: "postgresql://user:password@localhost:5432/ndr_rescue",
    TMS_KEY_ENCRYPTION_SECRET: TEST_ENCRYPTION_SECRET,
    OPT_OUT_HASH_SECRET: "test-only-opt-out-hash-secret-32chars",
    EVAL_HOOKS_ENABLED: String(evalEnabled),
    LOG_LEVEL: "error",
  });
}

describe("eval endpoints", () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function setup(evalEnabled = true, agentDeps?: AgentDeps) {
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
      agentDeps,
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

  it("wires the agent into /messages, persists state and token usage, and never leaks internal text", async () => {
    const provider = new FakeLlmProvider([
      llmJson({ detected_language: "hi", intent: "prepaid", extracted: { payment_switch: true } }),
    ]);
    const agentDeps: AgentDeps = {
      llm: new AgentLlmClient({ provider, primaryModel: "model-primary", backoffMs: 0, sleep: async () => {} }),
    };
    const { app, fake, repo } = await setup(true, agentDeps);
    fake.validApiKey = "tms_key_for_messages";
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
      payload: { awb: "A2", tms_api_key: "tms_key_for_messages" },
    });
    const { conversation_id } = start.json();

    const res = await app.inject({
      method: "POST",
      url: `/api/eval/conversations/${conversation_id}/messages`,
      payload: { text: "ऑनलाइन भुगतान कर सकता हूँ?" },
    });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.messages.length).toBe(1);
    expect(body.messages[0].text).toMatch(/[\u0900-\u097F]/);
    expect(body.messages[0].text).not.toMatch(/COD_NOT_READY|ready_to_write|TMS|LLM|reason_code/i);
    expect(body.messages[0].text).toContain("पुष्टि");

    const msgs = await repo.listMessages(conversation_id);
    expect(msgs.map((m) => m.role)).toEqual(["agent", "customer", "agent"]);
    expect(msgs[1].text).toBe("ऑनलाइन भुगतान कर सकता हूँ?");

    const state = await repo.getAgentState(conversation_id);
    expect(state?.state).toBe("awaiting_confirmation");
    expect(state?.pendingAction).toBe("prepaid");
    expect(state?.outcomeAction).toBe("none");
    expect(repo.agentTurns).toEqual([
      expect.objectContaining({
        conversationId: conversation_id,
        model: "model-primary",
        totalTokens: 20,
        outcomeAction: "none",
      }),
    ]);
    expect(fake.calls.some((c) => c.method === "POST")).toBe(false); // no TMS writes in P3
  });

  it("uses the decrypted conversation TMS key only for pincode reads", async () => {
    const provider = new FakeLlmProvider([
      llmJson({
        detected_language: "en",
        intent: "address_update",
        extracted: {
          address_line1: "Flat 302, Shanti Apartments",
          landmark: "SBI ATM",
          city: "Bengaluru",
          pincode: "560038",
        },
      }),
    ]);
    const agentDeps: AgentDeps = {
      llm: new AgentLlmClient({ provider, primaryModel: "model-primary", backoffMs: 0, sleep: async () => {} }),
    };
    const { app, fake } = await setup(true, agentDeps);
    fake.validApiKey = "pincode_read_key";
    fake.seedNdr({
      ndr_id: "NDR3",
      awb: "A3",
      brand: "Bewakoof",
      reason_code: "ADDRESS_ISSUE",
      customer: { name: "Kavya", preferred_language: "en" },
    });
    const start = await app.inject({
      method: "POST",
      url: "/api/eval/conversations",
      payload: { awb: "A3", tms_api_key: "pincode_read_key" },
    });
    const { conversation_id } = start.json();

    const res = await app.inject({
      method: "POST",
      url: `/api/eval/conversations/${conversation_id}/messages`,
      payload: { text: "Flat 302, Shanti Apartments, near SBI ATM, Bengaluru 560038" },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().messages[0].text).toContain("560038");
    expect(fake.calls.some((c) => c.method === "GET" && c.url === "/v1/pincodes/560038")).toBe(true);
    expect(fake.calls.some((c) => c.method === "POST")).toBe(false);
  });

  it("seeds NDR city/address defaults and confirms an address update, then executes idempotent writeback (P4)", async () => {
    const provider = new FakeLlmProvider([
      llmJson({
        detected_language: "en",
        intent: "address_update",
        extracted: {
          address_line1: "[ADDRESS_LINE1_1]",
          landmark: "[LANDMARK_1]",
          city: null,
          pincode: "[PINCODE_1]",
        },
      }),
    ]);
    const agentDeps: AgentDeps = {
      llm: new AgentLlmClient({ provider, primaryModel: "model-primary", backoffMs: 0, sleep: async () => {} }),
    };
    const { app, fake, repo } = await setup(true, agentDeps);
    fake.validApiKey = "ndr_default_key";
    fake.seedNdr({
      ndr_id: "NDR4",
      awb: "A4",
      brand: "Bewakoof",
      reason_code: "ADDRESS_ISSUE",
      customer: { name: "Kavya", preferred_language: "en" },
      address: { line1: "12, Old Street", landmark: "Old Temple", city: "Bengaluru", pincode: "560001" },
    });
    const start = await app.inject({
      method: "POST",
      url: "/api/eval/conversations",
      payload: { awb: "A4", tms_api_key: "ndr_default_key" },
    });
    const { conversation_id } = start.json();
    const seeded = await repo.getAgentState(conversation_id);
    expect(seeded?.collected).toMatchObject({
      line1: "12, Old Street",
      landmark: "Old Temple",
      city: "Bengaluru",
      pincode: "560001",
    });

    const first = await app.inject({
      method: "POST",
      url: `/api/eval/conversations/${conversation_id}/messages`,
      payload: {
        text: "The address is wrong. It is Flat 302, Shanti Apartments, Sector 21, near SBI ATM, pincode 560038",
      },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json().messages[0].text).toContain("Bengaluru");
    expect(first.json().messages[0].text).toContain("560038");
    const afterFirst = await repo.getAgentState(conversation_id);
    expect(afterFirst?.state).toBe("awaiting_confirmation");
    expect(afterFirst?.pendingAction).toBe("address_update");
    expect(afterFirst?.askedFor).toBeNull();

    const second = await app.inject({
      method: "POST",
      url: `/api/eval/conversations/${conversation_id}/messages`,
      payload: { text: "Yes, correct" },
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().messages[0].text).toMatch(/confirmed/i);
    const afterSecond = await repo.getAgentState(conversation_id);
    expect(afterSecond?.outcomeAction).toBe("address_update");
    expect(afterSecond?.writebackStatus).toBe("succeeded");
    expect(fake.calls.some((c) => c.method === "GET" && c.url === "/v1/pincodes/560038")).toBe(true);
    // P4: one address write-back executed.
    const addressWrites = fake.calls.filter((c) => c.method === "POST" && c.url === "/v1/shipments/A4/address");
    expect(addressWrites).toHaveLength(1);
    expect(addressWrites[0].idempotencyKey).toBeTruthy();
    // Conversation resolved and later message does not trigger another write.
    const conv = await repo.getConversation(conversation_id);
    expect(conv?.status).toBe("resolved");
    const third = await app.inject({
      method: "POST",
      url: `/api/eval/conversations/${conversation_id}/messages`,
      payload: { text: "hello again" },
    });
    expect(third.statusCode).toBe(200);
    expect(third.json().messages[0].text).toMatch(/already been handled/i);
    const addressWritesAfter = fake.calls.filter((c) => c.method === "POST" && c.url === "/v1/shipments/A4/address");
    expect(addressWritesAfter).toHaveLength(1);
  });

  it("persists askedFor so a genuinely missing field is asked only once", async () => {
    const provider = new FakeLlmProvider([
      llmJson({
        detected_language: "en",
        intent: "address_update",
        extracted: {
          address_line1: "[ADDRESS_LINE1_1]",
          landmark: null,
          city: null,
          pincode: "[PINCODE_1]",
        },
      }),
      llmJson({
        detected_language: "en",
        intent: "address_update",
        extracted: {
          address_line1: "[ADDRESS_LINE1_1]",
          landmark: null,
          city: null,
          pincode: "[PINCODE_1]",
        },
      }),
    ]);
    const agentDeps: AgentDeps = {
      llm: new AgentLlmClient({ provider, primaryModel: "model-primary", backoffMs: 0, sleep: async () => {} }),
    };
    const { app, fake, repo } = await setup(true, agentDeps);
    fake.validApiKey = "ask_once_key";
    fake.seedNdr({
      ndr_id: "NDR5",
      awb: "A5",
      brand: "Plum",
      reason_code: "ADDRESS_ISSUE",
      customer: { name: "Kavya", preferred_language: "en" },
      address: { city: "Bengaluru" },
    });
    const start = await app.inject({
      method: "POST",
      url: "/api/eval/conversations",
      payload: { awb: "A5", tms_api_key: "ask_once_key" },
    });
    const { conversation_id } = start.json();

    const first = await app.inject({
      method: "POST",
      url: `/api/eval/conversations/${conversation_id}/messages`,
      payload: { text: "Flat 302, Shanti Apartments, Sector 21, pincode 560038" },
    });
    expect(first.statusCode).toBe(200);
    expect(first.json().messages[0].text).toBe("Please share a nearby landmark.");
    expect((await repo.getAgentState(conversation_id))?.askedFor).toBe("landmark");

    const second = await app.inject({
      method: "POST",
      url: `/api/eval/conversations/${conversation_id}/messages`,
      payload: { text: "Flat 302, Shanti Apartments, Sector 21, somewhere nearby, pincode 560038" },
    });
    expect(second.statusCode).toBe(200);
    expect(second.json().messages[0].text).toMatch(/team will review/i);
    const afterSecond = await repo.getAgentState(conversation_id);
    expect(afterSecond?.handedOver).toBe(true);
    expect(afterSecond?.outcomeAction).toBe("hand_over");
  });

  it("persists pincodeRetries so a rejected pincode allows one more attempt before handover", async () => {
    const provider = new FakeLlmProvider([
      llmJson({
        intent: "address_update",
        extracted: {
          address_line1: "Flat 302, Shanti Apartments",
          landmark: "SBI ATM",
          city: "Delhi",
          pincode: "41102",
        },
      }),
    ]);
    const agentDeps: AgentDeps = {
      llm: new AgentLlmClient({ provider, primaryModel: "model-primary", backoffMs: 0, sleep: async () => {} }),
    };
    const { app, fake, repo } = await setup(true, agentDeps);
    fake.validApiKey = "tms_test_key_retry";
    fake.seedNdr({
      ndr_id: "NDR_retry",
      awb: "A_retry",
      brand: "Plum",
      reason_code: "ADDRESS_ISSUE",
      customer: { name: "Kavya", preferred_language: "en" },
    });
    const start = await app.inject({
      method: "POST",
      url: "/api/eval/conversations",
      payload: { awb: "A_retry", tms_api_key: "tms_test_key_retry" },
    });
    const { conversation_id } = start.json();

    const send = (text: string) =>
      app.inject({
        method: "POST",
        url: `/api/eval/conversations/${conversation_id}/messages`,
        payload: { text },
      });

    const first = await send("Flat 302, Shanti Apartments, near SBI ATM, pincode 41102");
    expect(first.statusCode).toBe(200);
    expect(first.json().messages[0].text).toMatch(/valid 6-digit serviceable pincode/i);
    expect((await repo.getAgentState(conversation_id))?.pincodeRetries).toBe(1);

    const second = await send("Sorry, 999999");
    expect(second.statusCode).toBe(200);
    expect(second.json().messages[0].text).toMatch(/valid 6-digit serviceable pincode/i);
    expect((await repo.getAgentState(conversation_id))?.pincodeRetries).toBe(2);

    const third = await send("Sorry, 999999");
    expect(third.statusCode).toBe(200);
    expect(third.json().messages[0].text).toMatch(/team will review/i);
    const state = await repo.getAgentState(conversation_id);
    expect(state?.handedOver).toBe(true);
    expect(state?.pincodeRetries).toBe(2); // no extra attempt beyond the allowed ones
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
