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

const DEVANAGARI = /[\u0900-\u097F]/;
const ROMAN = /[A-Za-z]/;

describe("chat route: script consistency (hi = Devanagari, hinglish = Roman)", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

  async function setup(llmResponses: string[], preferredLanguage: string | null, awb = "AWB-SC1") {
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
    fake.seedNdr({ ndr_id: `NDR-${awb}`, awb, brand: "Plum", reason_code: "CUSTOMER_NOT_REACHABLE", customer: { name: "Kavya", preferred_language: preferredLanguage } });
    const session = await app.inject({ method: "POST", url: "/api/chat/demo/session", payload: {} });
    const sid = session.json().demoSessionId as string;
    const start = await app.inject({ method: "POST", url: "/api/chat/demo/conversations", payload: { demoSessionId: sid, awb } });
    const convId = start.json().conversation_id as string;
    return { fake, repo, app, convId };
  }

  function replyText(res: any) {
    return String(res.json().messages?.[0]?.text ?? "");
  }

  it("Devanagari 'hi' conversation answers Devanagari through confirm, writeback success and already-handled", async () => {
    const { fake, repo, app, convId } = await setup([
      llmJson({ detected_language: "hi", intent: "reattempt", extracted: { date: "2026-12-26", slot: "morning" }, reply_text: "Kya main kal subah confirm kar doon?" }),
    ], "hi");

    const r1 = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "कल सुबह आ जाइए" } });
    expect(r1.statusCode).toBe(200);
    const t1 = replyText(r1);
    expect(t1).toContain("क्या मैं 2026-12-26 (morning) के लिए री-अटेम्प्ट की पुष्टि करूँ?");
    expect(t1).not.toMatch(/Kya main|confirm karoon/i);
    expect((await repo.getAgentState(convId))?.language).toBe("hi");

    // Short Roman ack keeps the established Devanagari language.
    const r2 = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "haan" } });
    expect(r2.statusCode).toBe(200);
    const t2 = replyText(r2);
    expect(t2).toBe("आपका अनुरोध पुष्टि हो गया है।");
    expect(t2).toMatch(DEVANAGARI);
    expect(t2).not.toMatch(/Aapka request confirm ho gaya hai/i);

    expect(fake.calls.filter((c) => c.method === "POST" && c.url.includes("/reattempt"))).toHaveLength(1);

    const r3 = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "ok" } });
    expect(r3.statusCode).toBe(200);
    const t3 = replyText(r3);
    expect(t3).toBe("आपका अनुरोध पहले ही संभाला जा चुका है। यदि और सहायता चाहिए तो कृपया हमारी टीम से संपर्क करें।");
    expect(t3).toMatch(DEVANAGARI);
    expect(t3).not.toMatch(/pehle hi handle/i);
  });

  it("Roman 'kal subah aa jao' in a 'hi' conversation is answered in Hinglish, and short acks keep Hinglish", async () => {
    // Even if the LLM mislabels the Roman message as "hi", the reply must follow the customer's Roman script.
    const { fake, repo, app, convId } = await setup([
      llmJson({ detected_language: "hi", intent: "reattempt", extracted: { date: "2026-12-26", slot: "morning" }, reply_text: "Kya main kal subah confirm kar doon?" }),
    ], "hi");

    const r1 = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "kal subah aa jao" } });
    expect(r1.statusCode).toBe(200);
    const t1 = replyText(r1);
    expect(t1).toContain("Kya main 2026-12-26 (morning) ke liye reattempt confirm karoon?");
    expect(t1).not.toMatch(DEVANAGARI);
    expect((await repo.getAgentState(convId))?.language).toBe("hinglish");

    const r2 = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "haan" } });
    expect(r2.statusCode).toBe(200);
    const t2 = replyText(r2);
    expect(t2).toBe("Aapka request confirm ho gaya hai.");
    expect(t2).toMatch(ROMAN);
    expect(t2).not.toMatch(DEVANAGARI);

    expect(fake.calls.filter((c) => c.method === "POST" && c.url.includes("/reattempt"))).toHaveLength(1);

    const r3 = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "ok" } });
    expect(r3.statusCode).toBe(200);
    const t3 = replyText(r3);
    expect(t3).toBe("Aapka request pehle hi handle ho chuka hai. Agar aur madad chahiye to hamari team se sampark karein.");
    expect(t3).not.toMatch(DEVANAGARI);
  });

  it("Devanagari 'hi' writeback unknown/failed reply stays Devanagari", async () => {
    const { fake, app, convId } = await setup([
      llmJson({ detected_language: "hi", intent: "reattempt", extracted: { date: "2026-12-26", slot: "morning" }, reply_text: "Kya main kal subah confirm kar doon?" }),
    ], "hi", "AWB-SC-FAIL");
    fake.setFault("POST", "/v1/shipments/AWB-SC-FAIL/reattempt", { status500: true });

    const r1 = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "कल सुबह आ जाइए" } });
    expect(r1.statusCode).toBe(200);
    expect(replyText(r1)).toContain("री-अटेम्प्ट की पुष्टि");

    const r2 = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "हाँ" } });
    expect(r2.statusCode).toBe(200);
    const t2 = replyText(r2);
    expect(t2).toBe("आपका अनुरोध दर्ज कर लिया गया है। हमारी टीम इसकी पुष्टि करेगी।");
    expect(t2).toMatch(DEVANAGARI);
    expect(t2).not.toMatch(/Aapka request note kar liya gaya hai/i);
  });
});
