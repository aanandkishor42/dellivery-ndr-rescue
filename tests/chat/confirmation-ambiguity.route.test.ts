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

describe("chat route: ambiguous confirmation must not trigger TMS writes", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

  async function setupAwaitingConfirmation() {
    const fake = new FakeTmsServer();
    const baseUrl = await fake.start();
    const repo = new InMemoryRepo();
    const tmsRegistry = new TmsClientRegistry({ baseUrl, maxPerMinute: 1000, sleep: async () => {}, now: () => NOW });
    const provider = new FakeLlmProvider([llmJson(), llmJson(), llmJson()]);
    const llm = new AgentLlmClient({ provider, primaryModel: "model-primary", backoffMs: 0, sleep: async () => {} });
    const agentDeps: AgentDeps = { llm };
    const app = buildApp({ env: testEnv(baseUrl), repo, tmsRegistry, agentDeps, logger: false, now: () => NOW });
    await app.ready();
    cleanups.push(async () => { await app.close(); await fake.stop(); });
    fake.validApiKey = "tms_test_key_1";
    fake.seedNdr({ ndr_id: "NDR-CONF", awb: "AWB-CONF", brand: "Plum", reason_code: "CUSTOMER_NOT_REACHABLE", customer: { name: "Kavya", preferred_language: "en" } });

    const session = await app.inject({ method: "POST", url: "/api/chat/demo/session", payload: {} });
    const sid = session.json().demoSessionId as string;
    const start = await app.inject({ method: "POST", url: "/api/chat/demo/conversations", payload: { demoSessionId: sid, awb: "AWB-CONF" } });
    const convId = start.json().conversation_id as string;

    // Force awaiting_confirmation with a valid reattempt.
    const state = await repo.getAgentState(convId);
    expect(state).toBeTruthy();
    state!.collected = { ...(state!.collected ?? {}), date: "2026-12-26", slot: "morning" };
    state!.pendingAction = "reattempt";
    state!.state = "awaiting_confirmation";
    await repo.saveAgentTurn(state!, { conversationId: convId, model: "m", promptTokens: 0, completionTokens: 0, totalTokens: 0, fallbackUsed: false, handedOver: false, outcomeAction: "none" });
    return { fake, repo, app, convId };
  }

  function tmsWrites(fake: FakeTmsServer) {
    return fake.calls.filter((c) => c.method === "POST" && /\/reattempt|\/address-change|\/rto|\/opt-out/.test(c.url));
  }

  it('"yes?" while awaiting confirmation causes zero TMS writes', async () => {
    const { fake, repo, app, convId } = await setupAwaitingConfirmation();
    const res = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "yes?" } });
    expect(res.statusCode).toBe(200);
    expect(tmsWrites(fake)).toHaveLength(0);
    expect(await repo.listActionLedger(convId)).toHaveLength(0);
    expect((await repo.getAgentState(convId))?.state).toBe("awaiting_confirmation");
  });

  it('"hai" while awaiting confirmation causes zero TMS writes', async () => {
    const { fake, repo, app, convId } = await setupAwaitingConfirmation();
    const res = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "hai" } });
    expect(res.statusCode).toBe(200);
    expect(tmsWrites(fake)).toHaveLength(0);
    expect(await repo.listActionLedger(convId)).toHaveLength(0);
    expect((await repo.getAgentState(convId))?.state).toBe("awaiting_confirmation");
  });
});