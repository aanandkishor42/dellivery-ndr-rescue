import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadEnv } from "../../src/env.js";
import { InMemoryRepo } from "../../src/db/memoryRepo.js";
import { TmsClientRegistry } from "../../src/tms/registry.js";
import { AgentLlmClient } from "../../src/agent/llmClient.js";
import type { AgentDeps } from "../../src/agent/stateMachine.js";
import { FakeLlmProvider, llmJson } from "../helpers/fakeLlm.js";
import { FakeTmsServer } from "../helpers/fakeTms.js";
import { executeWriteback } from "../../src/writeback/execute.js";

const TEST_ENCRYPTION_SECRET = "test-only-encryption-secret-32chars";

function testEnv() {
  return loadEnv({
    DATABASE_URL: "postgresql://user:password@localhost:5432/ndr_rescue",
    TMS_KEY_ENCRYPTION_SECRET: TEST_ENCRYPTION_SECRET,
    OPT_OUT_HASH_SECRET: "test-only-opt-out-hash-secret-32chars",
    EVAL_HOOKS_ENABLED: "true",
    LOG_LEVEL: "error",
    REMINDER_DELAY_SECONDS_OVERRIDE: "3600",
  });
}

describe("P4 writeback", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
  const NOW = new Date("2026-12-23T10:00:00Z"); // IST 2026-12-23 15:30
  const nowFn = () => NOW;

  async function setup(agentDeps?: AgentDeps) {
    const fake = new FakeTmsServer();
    const baseUrl = await fake.start();
    const repo = new InMemoryRepo();
    const tmsRegistry = new TmsClientRegistry({ baseUrl, maxPerMinute: 1000, sleep: async () => {}, now: nowFn });
    const app = buildApp({ env: testEnv(), repo, tmsRegistry, agentDeps, logger: false, now: nowFn });
    await app.ready();
    cleanups.push(async () => { await app.close(); await fake.stop(); });
    return { fake, repo, app, tmsRegistry };
  }

  async function startConv(app: any, fake: FakeTmsServer, awb: string, reason = "ADDRESS_ISSUE", lang = "en") {
    fake.validApiKey = "k1";
    fake.seedNdr({ ndr_id: `NDR-${awb}`, awb, brand: "Plum", reason_code: reason, customer: { name: "Kavya", preferred_language: lang } });
    const start = await app.inject({ method: "POST", url: "/api/eval/conversations", payload: { awb, tms_api_key: "k1" } });
    return start.json().conversation_id as string;
  }

  it("executes writeback once and ledger prevents double reschedule", async () => {
    const provider = new FakeLlmProvider([
      llmJson({ intent: "reattempt", extracted: { date: "2026-12-24", slot: "morning" } }),
    ]);
    const agentDeps: AgentDeps = { llm: new AgentLlmClient({ provider, primaryModel: "m", backoffMs: 0, sleep: async () => {} }) };
    const { app, fake, repo, tmsRegistry } = await setup(agentDeps);
    const convId = await startConv(app, fake, "AWB1", "CUSTOMER_NOT_REACHABLE", "en");

    // confirm flow
    const ask = await app.inject({ method: "POST", url: `/api/eval/conversations/${convId}/messages`, payload: { text: "Tomorrow morning please" } });
    expect(ask.statusCode).toBe(200);
    // force collected date/slot via state (deterministic for test) then confirm
    const state = await repo.getAgentState(convId);
    if (state) { state.collected.date = "2026-12-24"; state.collected.slot = "morning"; state.pendingAction = "reattempt"; state.state = "awaiting_confirmation"; await repo.saveAgentTurn(state, { conversationId: convId, model: "m", promptTokens: 0, completionTokens: 0, totalTokens: 0, fallbackUsed: false, handedOver: false, outcomeAction: "none" }); }

    const confirm = await app.inject({ method: "POST", url: `/api/eval/conversations/${convId}/messages`, payload: { text: "Yes" } });
    expect(confirm.statusCode).toBe(200);
    expect(confirm.json().messages[0].text).toMatch(/confirmed/i);
    const writes = fake.calls.filter((c) => c.method === "POST" && c.url.includes("/reattempt"));
    expect(writes).toHaveLength(1);

    // Ledger row exists and is succeeded.
    const ledger = await repo.getActionLedger(convId, "reattempt");
    expect(ledger?.status).toBe("succeeded");

    // Second direct request for same action type is answered from ledger / no second TMS write.
    const conv = (await repo.getConversation(convId))!;
    const agentState = (await repo.getAgentState(convId))!;
    const res2 = await executeWriteback(
      { repo, tmsRegistry, encryptionSecret: TEST_ENCRYPTION_SECRET, now: nowFn },
      { conversation: conv, state: { ...agentState, language: "en" as any, phase: agentState.state as any, collected: agentState.collected as any, pendingAction: "reattempt", redirectCount: 0, optedOut: false, handedOver: false, reasonCode: conv.reasonCode } as any, outcomeAction: "reattempt", collected: { date: "2026-12-24", slot: "morning" } as any },
    );
    const writesAfter = fake.calls.filter((c) => c.method === "POST" && c.url.includes("/reattempt"));
    expect(writesAfter).toHaveLength(1);
    expect(res2?.status).toBe("already_succeeded");
  });

  it("handles ambiguous drop-after-write by read-after-write verification (no double reschedule)", async () => {
    const provider = new FakeLlmProvider([
      llmJson({ intent: "reattempt", extracted: { date: "2026-12-24", slot: "afternoon" } }),
    ]);
    const agentDeps: AgentDeps = { llm: new AgentLlmClient({ provider, primaryModel: "m", backoffMs: 0, sleep: async () => {} }) };
    const { app, fake, repo } = await setup(agentDeps);
    const convId = await startConv(app, fake, "AWB2", "FUTURE_DELIVERY_REQUESTED", "en");

    const ask = await app.inject({ method: "POST", url: `/api/eval/conversations/${convId}/messages`, payload: { text: "Tomorrow afternoon" } });
    expect(ask.statusCode).toBe(200);
    const state = await repo.getAgentState(convId);
    if (state) { state.collected.date = "2026-12-24"; state.collected.slot = "afternoon"; state.pendingAction = "reattempt"; state.state = "awaiting_confirmation"; await repo.saveAgentTurn(state, { conversationId: convId, model: "m", promptTokens: 0, completionTokens: 0, totalTokens: 0, fallbackUsed: false, handedOver: false, outcomeAction: "none" }); }

    // drop response after write is applied
    fake.setFault("POST", "/v1/shipments/AWB2/reattempt", { dropAfterWrite: true });

    const confirm = await app.inject({ method: "POST", url: `/api/eval/conversations/${convId}/messages`, payload: { text: "Yes" } });
    expect(confirm.statusCode).toBe(200);
    // should be verified as landed (read-after-write) => confirmed, no "unknown" claim of success
    expect(confirm.json().messages[0].text).toMatch(/confirmed/i);
    expect(confirm.json().messages[0].text).not.toMatch(/noted/i);

    const writes = fake.appliedWrites.filter((c) => c.method === "POST" && c.url.includes("/reattempt"));
    expect(writes).toHaveLength(1); // only one actual applied reschedule
    const conv = await repo.getConversation(convId);
    expect(conv?.status).toBe("resolved");
  });

  it("marks unknown and hands over when ambiguous and verification cannot confirm", async () => {
    const provider = new FakeLlmProvider([
      llmJson({ intent: "reattempt", extracted: { date: "2026-12-24", slot: "evening" } }),
    ]);
    const agentDeps: AgentDeps = { llm: new AgentLlmClient({ provider, primaryModel: "m", backoffMs: 0, sleep: async () => {} }) };
    const { app, fake, repo } = await setup(agentDeps);
    const convId = await startConv(app, fake, "AWB3", "CUSTOMER_NOT_REACHABLE", "en");
    const state = await repo.getAgentState(convId);
    if (state) { state.collected.date = "2026-12-24"; state.collected.slot = "evening"; state.pendingAction = "reattempt"; state.state = "awaiting_confirmation"; await repo.saveAgentTurn(state, { conversationId: convId, model: "m", promptTokens: 0, completionTokens: 0, totalTokens: 0, fallbackUsed: false, handedOver: false, outcomeAction: "none" }); }

    // 500 on write (ambiguous), and GET verification also fails
    fake.setFault("POST", "/v1/shipments/AWB3/reattempt", { status500: true });
    fake.setFault("GET", "/v1/shipments/AWB3", { status500: true });

    const confirm = await app.inject({ method: "POST", url: `/api/eval/conversations/${convId}/messages`, payload: { text: "Yes" } });
    expect(confirm.statusCode).toBe(200);
    const text = confirm.json().messages[0].text;
    expect(text).toMatch(/noted|team will confirm/i);
    expect(text).not.toMatch(/confirmed/i);
    const st = await repo.getAgentState(convId);
    expect(st?.handedOver).toBe(true);
    expect(st?.writebackStatus).toBe("unknown");
  });

  it("closed/resolved conversation never triggers a second write", async () => {
    const provider = new FakeLlmProvider([
      llmJson({ intent: "reattempt", extracted: { date: "2026-12-24", slot: "morning" } }),
    ]);
    const agentDeps: AgentDeps = { llm: new AgentLlmClient({ provider, primaryModel: "m", backoffMs: 0, sleep: async () => {} }) };
    const { app, fake, repo } = await setup(agentDeps);
    const convId = await startConv(app, fake, "AWB4", "CUSTOMER_NOT_REACHABLE", "en");
    const state = await repo.getAgentState(convId);
    if (state) { state.collected.date = "2026-12-24"; state.collected.slot = "morning"; state.pendingAction = "reattempt"; state.state = "awaiting_confirmation"; await repo.saveAgentTurn(state, { conversationId: convId, model: "m", promptTokens: 0, completionTokens: 0, totalTokens: 0, fallbackUsed: false, handedOver: false, outcomeAction: "none" }); }

    const confirm = await app.inject({ method: "POST", url: `/api/eval/conversations/${convId}/messages`, payload: { text: "Yes" } });
    expect(confirm.statusCode).toBe(200);
    expect(fake.calls.filter((c) => c.method === "POST" && c.url.includes("/reattempt"))).toHaveLength(1);

    const again = await app.inject({ method: "POST", url: `/api/eval/conversations/${convId}/messages`, payload: { text: "Reschedule again please" } });
    expect(again.statusCode).toBe(200);
    expect(again.json().messages[0].text).toMatch(/already been handled/i);
    expect(fake.calls.filter((c) => c.method === "POST" && c.url.includes("/reattempt"))).toHaveLength(1);
  });

  it("definitive 4xx failure allows corrected retry with new idempotency key; succeeded/unknown block", async () => {
    const { app, fake, repo, tmsRegistry } = await setup();
    const convId = await (async () => {
      fake.validApiKey = "k1";
      fake.seedNdr({ ndr_id: "NDR-R4", awb: "AWB-R4", brand: "Plum", reason_code: "CUSTOMER_NOT_REACHABLE", customer: { name: "K", preferred_language: "en" } });
      const start = await app.inject({ method: "POST", url: "/api/eval/conversations", payload: { awb: "AWB-R4", tms_api_key: "k1" } });
      return start.json().conversation_id as string;
    })();
    const conv = (await repo.getConversation(convId))!;
    const baseState: any = { reasonCode: conv.reasonCode, language: "en", phase: "ready_to_write", collected: { date: "2026-12-24", slot: "morning" }, pendingAction: "reattempt", askedFor: null, pincodeRetries: 0, redirectCount: 0, optedOut: false, handedOver: false };
    const deps = { repo, tmsRegistry, encryptionSecret: TEST_ENCRYPTION_SECRET, now: nowFn };

    // Definitive 4xx failure (BAD_DATE) -> failed, but not permanently blocking.
    fake.setFault("POST", "/v1/shipments/AWB-R4/reattempt", { status400: true });
    const r1 = await executeWriteback(deps, { conversation: conv, state: baseState, outcomeAction: "reattempt", collected: { date: "2026-12-24", slot: "morning" } as any });
    expect(r1?.status).toBe("failed");
    expect(r1?.ledgerStatus).toBe("failed");
    expect(fake.appliedWrites.filter((c) => c.url.includes("/reattempt"))).toHaveLength(0);

    // Corrected payload => new idempotency key => allowed retry, succeeds.
    fake.clearFault("POST", "/v1/shipments/AWB-R4/reattempt");
    const r2 = await executeWriteback(deps, { conversation: conv, state: { ...baseState, collected: { date: "2026-12-25", slot: "afternoon" } }, outcomeAction: "reattempt", collected: { date: "2026-12-25", slot: "afternoon" } as any });
    expect(r2?.status).toBe("succeeded");
    expect(r2?.idempotencyKey).not.toBe(r1?.idempotencyKey);
    expect(fake.appliedWrites.filter((c) => c.url.includes("/reattempt"))).toHaveLength(1);

    // Succeeded action blocks any second write (even different payload).
    const r3 = await executeWriteback(deps, { conversation: conv, state: { ...baseState, collected: { date: "2026-12-26", slot: "evening" } }, outcomeAction: "reattempt", collected: { date: "2026-12-26", slot: "evening" } as any });
    expect(r3?.status).toBe("already_succeeded");
    expect(fake.appliedWrites.filter((c) => c.url.includes("/reattempt"))).toHaveLength(1);

    // Unknown action blocks any second write.
    const conv2Id = await (async () => {
      fake.seedNdr({ ndr_id: "NDR-R5", awb: "AWB-R5", brand: "Plum", reason_code: "CUSTOMER_NOT_REACHABLE", customer: { name: "K", preferred_language: "en" } });
      const start = await app.inject({ method: "POST", url: "/api/eval/conversations", payload: { awb: "AWB-R5", tms_api_key: "k1" } });
      return start.json().conversation_id as string;
    })();
    const conv2 = (await repo.getConversation(conv2Id))!;
    const state2: any = { ...baseState, collected: { date: "2026-12-24", slot: "morning" } };
    fake.setFault("POST", "/v1/shipments/AWB-R5/reattempt", { status500: true });
    fake.setFault("GET", "/v1/shipments/AWB-R5", { status500: true });
    const u1 = await executeWriteback({ ...deps }, { conversation: conv2, state: state2, outcomeAction: "reattempt", collected: { date: "2026-12-24", slot: "morning" } as any });
    expect(u1?.status).toBe("unknown");
    fake.clearFault("POST", "/v1/shipments/AWB-R5/reattempt");
    fake.clearFault("GET", "/v1/shipments/AWB-R5");
    const u2 = await executeWriteback({ ...deps }, { conversation: conv2, state: { ...state2, collected: { date: "2026-12-25", slot: "afternoon" } }, outcomeAction: "reattempt", collected: { date: "2026-12-25", slot: "afternoon" } as any });
    expect(u2?.status).toBe("unknown");
    expect(fake.appliedWrites.filter((c) => c.url.includes("AWB-R5/reattempt"))).toHaveLength(0);
  });

  it("opt-out calls /opt-out ONLY and never RTO", async () => {
    const provider = new FakeLlmProvider([]);
    const agentDeps: AgentDeps = { llm: new AgentLlmClient({ provider, primaryModel: "m", backoffMs: 0, sleep: async () => {} }) };
    const { app, fake, repo } = await setup(agentDeps);
    const convId = await startConv(app, fake, "AWB5", "CUSTOMER_REFUSED", "en");

    const res = await app.inject({ method: "POST", url: `/api/eval/conversations/${convId}/messages`, payload: { text: "STOP. Don't contact me again." } });
    expect(res.statusCode).toBe(200);
    const posts = fake.calls.filter((c) => c.method === "POST");
    expect(posts.some((c) => c.url.includes("/opt-out"))).toBe(true);
    expect(posts.some((c) => c.url.includes("/rto"))).toBe(false);
    const conv = await repo.getConversation(convId);
    expect(conv?.status === "opted_out" || conv?.status === "resolved" || conv?.status === "closed").toBe(true);
  });
});
