import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadEnv } from "../../src/env.js";
import { InMemoryRepo } from "../../src/db/memoryRepo.js";
import { TmsClientRegistry } from "../../src/tms/registry.js";
import { AgentLlmClient } from "../../src/agent/llmClient.js";
import type { AgentDeps } from "../../src/agent/stateMachine.js";
import { FakeLlmProvider, llmJson } from "../helpers/fakeLlm.js";
import { FakeTmsServer } from "../helpers/fakeTms.js";

const TEST_ENCRYPTION_SECRET = "test-only-encryption-secret-32chars";
const NOW = new Date("2026-12-24T18:30:00Z"); // IST 2026-12-25, window 25-28
const DEVANAGARI = /[\u0900-\u097F]/;

function testEnv(baseUrl: string) {
  return loadEnv({
    DATABASE_URL: "postgresql://user:password@localhost:5432/ndr_rescue",
    TMS_BASE_URL: baseUrl,
    TMS_KEY_ENCRYPTION_SECRET: TEST_ENCRYPTION_SECRET,
    OPT_OUT_HASH_SECRET: "test-only-opt-out-hash-secret-32chars",
    EVAL_HOOKS_ENABLED: "true",
    LOG_LEVEL: "error",
  });
}

describe("chat route: language consistency", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

  async function setup(llmResponses: string[], preferredLanguage: string | null = "en") {
    const fake = new FakeTmsServer();
    const baseUrl = await fake.start();
    const repo = new InMemoryRepo();
    const tmsRegistry = new TmsClientRegistry({ baseUrl, maxPerMinute: 1000, sleep: async () => {}, now: () => NOW });
    const provider = new FakeLlmProvider(llmResponses);
    const llm = new AgentLlmClient({ provider, primaryModel: "model-primary", backoffMs: 0, sleep: async () => {} });
    const agentDeps: AgentDeps = { llm, now: () => NOW };
    const app = buildApp({ env: testEnv(baseUrl), repo, tmsRegistry, agentDeps, logger: false, now: () => NOW });
    await app.ready();
    cleanups.push(async () => { await app.close(); await fake.stop(); });
    fake.validApiKey = "tms_test_key_1";
    fake.seedNdr({ ndr_id: "NDR-L1", awb: "AWB-L1", brand: "Plum", reason_code: "CUSTOMER_NOT_REACHABLE", customer: { name: "Kavya", preferred_language: preferredLanguage } });
    const session = await app.inject({ method: "POST", url: "/api/chat/demo/session", payload: {} });
    const sid = session.json().demoSessionId as string;
    const start = await app.inject({ method: "POST", url: "/api/chat/demo/conversations", payload: { demoSessionId: sid, awb: "AWB-L1" } });
    const convId = start.json().conversation_id as string;
    return { fake, repo, app, provider, convId };
  }

  function replyText(res: any) {
    const body = res.json();
    return String(body.messages?.[0]?.text ?? body.replyText ?? "");
  }

  it("Hinglish: 'kal subah aa jao' then 'yes' stays Hinglish (confirm + writeback + already-handled)", async () => {
    const { fake, repo, app, convId } = await setup([
      // First message: LLM detects hinglish and extracts reattempt.
      llmJson({ detected_language: "hinglish", intent: "reattempt", extracted: { date: "2026-12-26", slot: "morning" }, reply_text: "Theek hai, kal subah confirm kar doon?" }),
    ], "en"); // preferred language en, but customer actually writes Hinglish

    const r1 = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "kal subah aa jao" } });
    expect(r1.statusCode).toBe(200);
    const t1 = replyText(r1);
    // Must be Hinglish/Roman (not English template)
    expect(t1).toMatch(/confirm|pakka|sahi/i);
    expect(t1).not.toMatch(/Your delivery reattempt|Please reply with "yes"/i);

    // "yes" is a short ack - must NOT switch to English.
    const r2 = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "yes" } });
    expect(r2.statusCode).toBe(200);
    const t2 = replyText(r2);
    expect(t2).not.toBe("Your request has been confirmed.");
    expect(t2).toMatch(/confirm ho gaya|request confirm/i);
    expect(t2.toLowerCase()).not.toContain("your request has been confirmed");

    // Writeback should have happened.
    const reattemptCalls = fake.calls.filter((c) => c.method === "POST" && c.url.includes("/reattempt"));
    expect(reattemptCalls).toHaveLength(1);

    // Already-handled follow-up must also stay Hinglish.
    const r3 = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "ok" } });
    expect(r3.statusCode).toBe(200);
    const t3 = replyText(r3);
    expect(t3).toMatch(/pehle hi handle|madad/i);
    expect(t3.toLowerCase()).not.toContain("your request has already been handled");
  });

  it("English: stays English through confirm + writeback + already-handled", async () => {
    const { fake, repo, app, convId } = await setup([
      llmJson({ detected_language: "en", intent: "reattempt", extracted: { date: "2026-12-26", slot: "morning" }, reply_text: "Shall I confirm tomorrow morning?" }),
    ], "en");

    const r1 = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "Tomorrow morning please" } });
    expect(r1.statusCode).toBe(200);
    const t1 = replyText(r1);
    expect(t1).toMatch(/confirm|yes/i);

    const r2 = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "yes" } });
    expect(r2.statusCode).toBe(200);
    const t2 = replyText(r2);
    expect(t2).toMatch(/Your request has been confirmed\./i);

    const reattemptCalls = fake.calls.filter((c) => c.method === "POST" && c.url.includes("/reattempt"));
    expect(reattemptCalls).toHaveLength(1);

    const r3 = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "ok" } });
    expect(r3.statusCode).toBe(200);
    const t3 = replyText(r3);
    expect(t3).toMatch(/already been handled/i);
  });

  it("Hindi (Devanagari): stays Hindi through confirm + writeback + already-handled; 'haan' does not switch", async () => {
    const { fake, repo, app, convId } = await setup([
      llmJson({ detected_language: "hi", intent: "reattempt", extracted: { date: "2026-12-26", slot: "morning" }, reply_text: "Kya main kal subah confirm kar doon?" }),
    ], "hi");

    const r1 = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "कल सुबह आ जाइए" } });
    expect(r1.statusCode).toBe(200);
    const t1 = replyText(r1);
    expect(t1).toContain("क्या मैं 2026-12-26 (morning) के लिए री-अटेम्प्ट की पुष्टि करूँ?");
    expect(t1).toMatch(DEVANAGARI);

    // "haan" is a short Latin ack - must keep Hindi, not switch to English.
    const r2 = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "haan" } });
    expect(r2.statusCode).toBe(200);
    const t2 = replyText(r2);
    expect(t2).not.toMatch(/Your request has been confirmed/i);
    expect(t2).toBe("आपका अनुरोध पुष्टि हो गया है।");
    expect(t2).toMatch(DEVANAGARI);

    const reattemptCalls = fake.calls.filter((c) => c.method === "POST" && c.url.includes("/reattempt"));
    expect(reattemptCalls).toHaveLength(1);

    const r3 = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "ok" } });
    expect(r3.statusCode).toBe(200);
    const t3 = replyText(r3);
    expect(t3).not.toMatch(/already been handled/i);
    expect(t3).toBe("आपका अनुरोध पहले ही संभाला जा चुका है। यदि और सहायता चाहिए तो कृपया हमारी टीम से संपर्क करें।");
    expect(t3).toMatch(DEVANAGARI);
  });

  it("Tamil: stays Tamil through confirm + writeback + already-handled; 'yes' does not switch", async () => {
    const { fake, repo, app, convId } = await setup([
      llmJson({ detected_language: "ta", intent: "reattempt", extracted: { date: "2026-12-26", slot: "morning" }, reply_text: "நாளை காலை உறுதிப்படுத்தவா?" }),
    ], "ta");

    const r1 = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "நாளை காலை வாருங்கள்" } });
    expect(r1.statusCode).toBe(200);
    const t1 = replyText(r1);
    expect(t1).not.toMatch(/Your delivery reattempt/i);

    const r2 = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "yes" } });
    expect(r2.statusCode).toBe(200);
    const t2 = replyText(r2);
    expect(t2).not.toMatch(/Your request has been confirmed/i);
    // Tamil confirmed reply
    expect(t2).toMatch(/உறுதிப்படுத்தப்பட்டது|confirmed/i);

    const reattemptCalls = fake.calls.filter((c) => c.method === "POST" && c.url.includes("/reattempt"));
    expect(reattemptCalls).toHaveLength(1);

    const r3 = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "ok" } });
    expect(r3.statusCode).toBe(200);
    const t3 = replyText(r3);
    expect(t3).not.toMatch(/already been handled/i);
  });
});
