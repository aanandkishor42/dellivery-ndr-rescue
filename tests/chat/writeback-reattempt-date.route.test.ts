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
const NOW = new Date("2026-12-24T18:30:00Z"); // IST 2026-12-25, window 25-28, Sunday=2026-12-27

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

describe("chat route: invalid reattempt date at write time", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

  async function setup(llmResponses: string[]) {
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
    return { fake, repo, app, provider };
  }

  it("invalid Sunday at write time => re-ask, zero TMS writes, no ledger row; then valid date succeeds exactly once", async () => {
    // LLM response for the "give me a valid date" message after re-ask. (Confirmations are deterministic.)
    const { fake, repo, app } = await setup([
      llmJson({ intent: "reattempt", extracted: { date: "2026-12-26", slot: "morning" }, reply_text: "OK" }),
    ]);
    fake.validApiKey = "tms_test_key_1";
    fake.seedNdr({ ndr_id: "NDR-C1", awb: "AWB-C1", brand: "Plum", reason_code: "CUSTOMER_NOT_REACHABLE", customer: { name: "Kavya", preferred_language: "en" } });

    const session = await app.inject({ method: "POST", url: "/api/chat/demo/session", payload: {} });
    expect(session.statusCode).toBe(200);
    const sid = session.json().demoSessionId as string;

    const start = await app.inject({ method: "POST", url: "/api/chat/demo/conversations", payload: { demoSessionId: sid, awb: "AWB-C1" } });
    expect(start.statusCode).toBe(200);
    const convId = start.json().conversation_id as string;

    // Force awaiting_confirmation with an invalid (Sunday, in-window) reattempt date.
    const state = await repo.getAgentState(convId);
    expect(state).toBeTruthy();
    state!.collected = { ...(state!.collected ?? {}), date: "2026-12-27", slot: "morning" }; // Sunday
    state!.pendingAction = "reattempt";
    state!.state = "awaiting_confirmation";
    await repo.saveAgentTurn(state!, { conversationId: convId, model: "m", promptTokens: 0, completionTokens: 0, totalTokens: 0, fallbackUsed: false, handedOver: false, outcomeAction: "none" });

    const confirmInvalid = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "Yes, confirm" } });
    expect(confirmInvalid.statusCode).toBe(200);
    const invalidBody = confirmInvalid.json();
    const replyText = String(invalidBody.messages?.[0]?.text ?? invalidBody.replyText ?? "");
    expect(replyText).toMatch(/morning|afternoon|evening/i);
    expect(replyText).not.toMatch(/noted|team will confirm/i);
    expect(replyText).not.toMatch(/confirmed|scheduled|booked/i);

    // Zero TMS write calls, no ledger row.
    const writeCalls = fake.calls.filter((c) =>
      c.method === "POST" && /\/reattempt|\/address-change|\/rto|\/opt-out/.test(c.url),
    );
    expect(writeCalls).toHaveLength(0);
    const ledger = await repo.listActionLedger(convId);
    expect(ledger).toHaveLength(0);

    // Stale invalid date cleared from collected state; conversation still collecting.
    const afterInvalid = await repo.getAgentState(convId);
    expect(afterInvalid?.state).toBe("collecting");
    expect(afterInvalid?.pendingAction).toBeNull();
    expect(afterInvalid?.collected?.date).toBeUndefined();
    expect(afterInvalid?.collected?.slot).toBeUndefined();
    const convAfterInvalid = await repo.getConversation(convId);
    expect(convAfterInvalid?.status).toBe("awaiting_customer");

    // Now provide a valid date; agent should move to awaiting_confirmation.
    const giveDate = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "Tomorrow morning 2026-12-26" } });
    expect(giveDate.statusCode).toBe(200);
    const giveBody = giveDate.json();
    const giveReply = String(giveBody.messages?.[0]?.text ?? giveBody.replyText ?? "");
    expect(giveReply).toMatch(/confirm|reply with/i);

    // Confirm valid date -> exactly one TMS reattempt write.
    const confirmValid = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "Yes, confirm" } });
    expect(confirmValid.statusCode).toBe(200);
    const okReply = String(confirmValid.json().messages?.[0]?.text ?? confirmValid.json().replyText ?? "");
    expect(okReply).toMatch(/confirmed|scheduled|booked/i);

    const reattemptCalls = fake.calls.filter((c) => c.method === "POST" && c.url.includes("/reattempt"));
    expect(reattemptCalls).toHaveLength(1);
    const ledgerAfter = await repo.listActionLedger(convId);
    expect(ledgerAfter.filter((r) => r.status === "succeeded")).toHaveLength(1);
  });
});