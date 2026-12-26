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

describe("chat route: ADDRESS_ISSUE day+slot must not resolve without address", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

  async function setup(llmResponses: string[], awb: string) {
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
    fake.seedNdr({
      ndr_id: `NDR-${awb}`,
      awb,
      brand: "Plum",
      reason_code: "ADDRESS_ISSUE",
      customer: { name: "Kavya", preferred_language: "hinglish" },
    });
    const session = await app.inject({ method: "POST", url: "/api/chat/demo/session", payload: {} });
    const sid = session.json().demoSessionId as string;
    const start = await app.inject({ method: "POST", url: "/api/chat/demo/conversations", payload: { demoSessionId: sid, awb } });
    const convId = start.json().conversation_id as string;
    return { fake, repo, app, convId };
  }

  function replyText(res: any) {
    return String(res.json().messages?.[0]?.text ?? "");
  }

  function tmsWrites(fake: FakeTmsServer) {
    return fake.calls.filter((c) => c.method === "POST" && c.url.startsWith("/v1/shipments/"));
  }

  it("day+slot only keeps date/slot, asks for address, and writes nothing to TMS", async () => {
    const { fake, repo, app, convId } = await setup([
      llmJson({ detected_language: "hinglish", intent: "reattempt", extracted: { date: "2026-12-26", slot: "morning" }, reply_text: "Theek hai, kal subah confirm kar doon?" }),
      llmJson({ detected_language: "hinglish", intent: "confirm", extracted: {}, reply_text: "Haan, sahi hai" }),
    ], "AWB-AI1");

    const r1 = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "kal subah aa jao" } });
    expect(r1.statusCode).toBe(200);
    const t1 = replyText(r1);
    expect(t1).toContain("2026-12-26 (morning)");
    expect(t1).toMatch(/sahi address|file wala address sahi/i);
    expect(t1).not.toMatch(/reattempt confirm karoon|confirm ho gaya/i);

    // Day and slot are remembered, but no action is pending confirmation and no TMS write happened.
    const st = await repo.getAgentState(convId);
    expect(st?.state).toBe("collecting");
    expect(st?.pendingAction).toBeNull();
    expect(st?.collected.date).toBe("2026-12-26");
    expect(st?.collected.slot).toBe("morning");
    expect((await repo.getConversation(convId))?.status).toBe("awaiting_customer");
    expect(tmsWrites(fake)).toHaveLength(0);

    // A short acknowledgement must not silently confirm a reattempt either.
    const r2 = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "Haan" } });
    expect(r2.statusCode).toBe(200);
    expect(tmsWrites(fake)).toHaveLength(0);
    expect((await repo.getConversation(convId))?.status).toBe("awaiting_customer");
    expect((await repo.getAgentState(convId))?.pendingAction).toBeNull();
  });

  it("day+slot followed by a corrected address resolves via address_update only", async () => {
    const { fake, repo, app, convId } = await setup([
      llmJson({ detected_language: "hinglish", intent: "reattempt", extracted: { date: "2026-12-26", slot: "morning" }, reply_text: "Theek hai, kal subah confirm kar doon?" }),
      llmJson({
        detected_language: "hinglish",
        intent: "address_update",
        extracted: {
          address_line1: "Flat 302, Shanti Apartments, Sector 21",
          landmark: "SBI ATM",
          city: "Bengaluru",
          pincode: "560038",
        },
        reply_text: "Address sahi hai",
      }),
    ], "AWB-AI2");

    const r1 = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "kal subah aa jao" } });
    expect(r1.statusCode).toBe(200);
    expect(tmsWrites(fake)).toHaveLength(0);

    const r2 = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "Address galat hai. Flat 302, Shanti Apartments, Sector 21, SBI ATM ke paas, Bengaluru, pincode 560038" } });
    expect(r2.statusCode).toBe(200);
    expect(replyText(r2)).toMatch(/address .* update karoon/i);
    expect((await repo.getAgentState(convId))?.pendingAction).toBe("address_update");
    expect(tmsWrites(fake)).toHaveLength(0);

    const r3 = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "Haan sahi hai" } });
    expect(r3.statusCode).toBe(200);
    expect(replyText(r3)).toBe("Aapka request confirm ho gaya hai.");
    expect(tmsWrites(fake).filter((c) => c.url.includes("/address"))).toHaveLength(1);
    expect(tmsWrites(fake).filter((c) => c.url.includes("/reattempt"))).toHaveLength(0);
    expect((await repo.getConversation(convId))?.status).toBe("resolved");
  });

  it("explicit confirmation that the address on file is right allows a reattempt only after confirmation", async () => {
    const { fake, repo, app, convId } = await setup([
      llmJson({ detected_language: "hinglish", intent: "reattempt", extracted: { date: "2026-12-26", slot: "morning" }, reply_text: "Kal subah theek hai" }),
    ], "AWB-AI3");

    const r1 = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "file wala address sahi hai, kal subah aa jao" } });
    expect(r1.statusCode).toBe(200);
    expect(replyText(r1)).toContain("Kya main 2026-12-26 (morning) ke liye reattempt confirm karoon?");
    expect((await repo.getAgentState(convId))?.pendingAction).toBe("reattempt");
    expect(tmsWrites(fake)).toHaveLength(0);

    const r2 = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "Haan" } });
    expect(r2.statusCode).toBe(200);
    expect(tmsWrites(fake).filter((c) => c.url.includes("/reattempt"))).toHaveLength(1);
    expect((await repo.getConversation(convId))?.status).toBe("resolved");
  });

  it("negation + valid day and slot keeps asking for a corrected address; 'Haan' then writes nothing to TMS", async () => {
    const { fake, repo, app, convId } = await setup([
      llmJson({ detected_language: "hinglish", intent: "reattempt", extracted: { date: "2026-12-26", slot: "morning" }, reply_text: "Theek hai" }),
      llmJson({ detected_language: "hinglish", intent: "other", reply_text: "Theek hai" }),
    ], "AWB-AI4");

    // A negation of the address on file plus a valid day and slot: the day/slot are kept,
    // but the negation must not count as an address-on-file confirmation.
    const r1 = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "kal subah aa jao, not the same address" } });
    expect(r1.statusCode).toBe(200);
    const t1 = replyText(r1);
    // The agent asks for a corrected address (or explicit on-file confirmation) instead of
    // offering a reattempt confirmation.
    expect(t1).toContain("Maine 2026-12-26 (morning) reattempt ke liye note kar liya hai");
    expect(t1).toContain("file wala address sahi hai");
    expect(t1).not.toMatch(/reattempt confirm karoon/);
    const st = await repo.getAgentState(convId);
    expect(st?.pendingAction).toBeNull();
    expect(st?.collected).toMatchObject({ date: "2026-12-26", slot: "morning" });
    expect(tmsWrites(fake)).toHaveLength(0);

    // A short acknowledgement afterwards must not confirm the reattempt either.
    const r2 = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "Haan" } });
    expect(r2.statusCode).toBe(200);
    expect(tmsWrites(fake).filter((c) => c.url.includes("/reattempt"))).toHaveLength(0);
    expect((await repo.getConversation(convId))?.status).not.toBe("resolved");
  });
});
