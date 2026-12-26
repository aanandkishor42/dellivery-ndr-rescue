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

function baseEnv(overrides: Record<string, string | undefined> = {}) {
  return loadEnv({
    DATABASE_URL: "postgresql://user:password@localhost:5432/ndr_rescue",
    TMS_KEY_ENCRYPTION_SECRET: TEST_ENCRYPTION_SECRET,
    OPT_OUT_HASH_SECRET: "test-only-opt-out-hash-secret-32chars",
    EVAL_HOOKS_ENABLED: "true",
    LOG_LEVEL: "error",
    OPS_USERNAME: "ops",
    OPS_PASSWORD: "pass123",
    OPS_SESSION_SECRET: "test-ops-session-secret-32-chars!!",
    LLM_PRICE_INPUT_PER_M: "10",
    LLM_PRICE_OUTPUT_PER_M: "20",
    ...overrides,
  });
}

describe("ops endpoints", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

  async function setup(opts: { env?: ReturnType<typeof baseEnv>; agentDeps?: AgentDeps } = {}) {
    const fake = new FakeTmsServer();
    const baseUrl = await fake.start();
    const repo = new InMemoryRepo();
    const tmsRegistry = new TmsClientRegistry({ baseUrl, maxPerMinute: 1000, sleep: async () => {} });
    const app = buildApp({ env: opts.env ?? baseEnv(), repo, tmsRegistry, agentDeps: opts.agentDeps, logger: false });
    await app.ready();
    cleanups.push(async () => { await app.close(); await fake.stop(); });
    return { fake, repo, app };
  }

  async function login(app: any) {
    const res = await app.inject({ method: "POST", url: "/api/ops/login", payload: { username: "ops", password: "pass123" } });
    expect(res.statusCode).toBe(200);
    const cookie = res.headers["set-cookie"];
    const raw = Array.isArray(cookie) ? cookie[0] : cookie;
    expect(String(raw)).toContain("ops_session=");
    return String(raw).split(";")[0];
  }

  it("returns 404 for ops console and API when env vars are not set, but server starts", async () => {
    const env = baseEnv({ OPS_USERNAME: undefined, OPS_PASSWORD: undefined, OPS_SESSION_SECRET: undefined });
    const { app } = await setup({ env });
    const health = await app.inject({ method: "GET", url: "/healthz" });
    // InMemoryRepo has checkDb in this implementation? InMemoryRepo implements checkDb() returning void.
    expect([200, 503]).toContain(health.statusCode);
    const ops = await app.inject({ method: "GET", url: "/ops" });
    expect(ops.statusCode).toBe(404);
    const api = await app.inject({ method: "GET", url: "/api/ops/conversations" });
    expect(api.statusCode).toBe(404);
    const login = await app.inject({ method: "POST", url: "/api/ops/login", payload: { username: "a", password: "b" } });
    expect(login.statusCode).toBe(404);
  });

  it("requires auth for ops API endpoints", async () => {
    const { app } = await setup();
    const res = await app.inject({ method: "GET", url: "/api/ops/conversations" });
    expect(res.statusCode).toBe(401);
    const m = await app.inject({ method: "GET", url: "/api/ops/metrics" });
    expect(m.statusCode).toBe(401);
  });

  it("lists conversations with filters and returns conversation detail", async () => {
    const { app, fake, repo } = await setup();
    fake.validApiKey = "tms_test_key_1";
    fake.seedNdr({ ndr_id: "N1", awb: "A1", brand: "Wakefit", reason_code: "ADDRESS_ISSUE", customer: { name: "Kavya", phone: "9167021521", preferred_language: "en" } });
    fake.seedNdr({ ndr_id: "N2", awb: "A2", brand: "Boat", reason_code: "COD_NOT_READY", customer: { name: "Raj", phone: "9167021522", preferred_language: "hi" } });
    const r1 = await app.inject({ method: "POST", url: "/api/eval/conversations", payload: { awb: "A1", tms_api_key: "tms_test_key_1" } });
    const r2 = await app.inject({ method: "POST", url: "/api/eval/conversations", payload: { awb: "A2", tms_api_key: "tms_test_key_1" } });
    expect(r1.statusCode).toBe(200);
    expect(r2.statusCode).toBe(200);

    const cookie = await login(app);
    const list = await app.inject({ method: "GET", url: "/api/ops/conversations?reasonCode=ADDRESS_ISSUE", headers: { cookie } });
    expect(list.statusCode).toBe(200);
    const body = list.json();
    expect(body.conversations.length).toBe(1);
    expect(body.conversations[0].reasonCode).toBe("ADDRESS_ISSUE");
    // no tenant key leaked
    expect(body.conversations[0].tenantKey).toBeUndefined();

    const id = body.conversations[0].id;
    const detail = await app.inject({ method: "GET", url: `/api/ops/conversations/${id}`, headers: { cookie } });
    expect(detail.statusCode).toBe(200);
    const d = detail.json();
    expect(d.conversation.id).toBe(id);
    expect(Array.isArray(d.messages)).toBe(true);
    expect(Array.isArray(d.timeline)).toBe(true);
    expect(Array.isArray(d.ledger)).toBe(true);
  });

  it("masks street address (line1/landmark) by field name but keeps city/pincode/date/slot and masks phones", async () => {
    const { app, fake, repo } = await setup();
    fake.validApiKey = "tms_test_key_1";
    fake.seedNdr({
      ndr_id: "N1",
      awb: "A1",
      brand: "Wakefit",
      reason_code: "ADDRESS_ISSUE",
      customer: { name: "Kavya", phone: "9167021521", preferred_language: "en" },
      address: { line1: "Flat 302, Shanti Apartments", landmark: "SBI ATM", city: "Bengaluru", pincode: "560038" },
    });
    const start = await app.inject({ method: "POST", url: "/api/eval/conversations", payload: { awb: "A1", tms_api_key: "tms_test_key_1" } });
    const { conversation_id } = start.json();
    // Seed date/slot into collected (as agent would) to confirm they stay unmasked.
    const st: any = (repo as any).agentStates.get(conversation_id);
    st.collected = { ...(st.collected ?? {}), date: "2026-12-26", slot: "morning" };
    (repo as any).agentStates.set(conversation_id, st);

    const cookie = await login(app);
    const detail = await app.inject({ method: "GET", url: `/api/ops/conversations/${conversation_id}`, headers: { cookie } });
    expect(detail.statusCode).toBe(200);
    const d = detail.json();
    const raw = JSON.stringify(d);
    // raw street address must never be sent to browser
    expect(raw).not.toContain("Flat 302, Shanti Apartments");
    expect(raw).not.toContain("SBI ATM");
    expect(d.state.collected.line1).toBe("******");
    expect(d.state.collected.landmark).toBe("******");
    // city/pincode/date/slot remain visible
    expect(d.state.collected.city).toBe("Bengaluru");
    expect(d.state.collected.pincode).toBe("560038");
    expect(d.state.collected.date).toBe("2026-12-26");
    expect(d.state.collected.slot).toBe("morning");
    // phone masking still applies in messages
    for (const m of d.messages) {
      expect(String(m.text)).not.toContain("9167021521");
    }
  });

  it("never sends a raw street address or customer name after an address update", async () => {
    const { app, fake, repo } = await setup();
    fake.validApiKey = "tms_test_key_1";
    fake.seedNdr({ ndr_id: "N1", awb: "A1", brand: "Wakefit", reason_code: "ADDRESS_ISSUE", customer: { name: "Kavya Sharma", phone: "9167021521", preferred_language: "en" } });
    const start = await app.inject({ method: "POST", url: "/api/eval/conversations", payload: { awb: "A1", tms_api_key: "tms_test_key_1" } });
    const { conversation_id } = start.json();
    const conv: any = await repo.getConversation(conversation_id);
    const payload = { line1: "Flat 302, Shanti Apartments", landmark: "SBI ATM", city: "Bengaluru", pincode: "560038" };
    await repo.appendMessage({ conversationId: conversation_id, tenantKey: conv.tenantKey, role: "customer", text: "Flat 302, Shanti Apartments, SBI ATM, Bengaluru 560038", language: "en" });
    await repo.insertActionLedgerPending({ id: "k1", tenantKey: conv.tenantKey, conversationId: conversation_id, awb: "A1", actionType: "address_update", normalizedPayload: payload, status: "pending" });

    await repo.appendTimelineEvent({ tenantKey: conv.tenantKey, conversationId: conversation_id, awb: "A1", eventType: "customer_message", detail: { masked: "Flat 302, Shanti Apartments, SBI ATM" } });

    const cookie = await login(app);
    const detail = await app.inject({ method: "GET", url: `/api/ops/conversations/${conversation_id}`, headers: { cookie } });
    const list = await app.inject({ method: "GET", url: "/api/ops/conversations", headers: { cookie } });
    for (const body of [detail.body, list.body]) {
      for (const hidden of ["Shanti", "SBI ATM", "Kavya", "Sharma", conv.tenantKey]) expect(body).not.toContain(hidden);
    }
    expect(detail.json().ledger[0].summary.pincode).toBe("560038");
  });

  it("takeover pauses agent and stores customer messages without agent reply; handback resumes", async () => {
    const { app, fake, repo } = await setup();
    fake.validApiKey = "tms_test_key_1";
    fake.seedNdr({ ndr_id: "N1", awb: "A1", brand: "Wakefit", reason_code: "ADDRESS_ISSUE", customer: { name: "Kavya", phone: "9167021521", preferred_language: "en" } });
    const start = await app.inject({ method: "POST", url: "/api/eval/conversations", payload: { awb: "A1", tms_api_key: "tms_test_key_1" } });
    const { conversation_id } = start.json();
    const cookie = await login(app);

    const take = await app.inject({ method: "POST", url: `/api/ops/conversations/${conversation_id}/takeover`, headers: { cookie }, payload: { reason: "manual" } });
    expect(take.statusCode).toBe(200);
    const stateAfterTake = await repo.getAgentState(conversation_id);
    expect(stateAfterTake?.opsPaused).toBe(true);

    // customer message while paused => stored, no agent reply
    const msg = await app.inject({ method: "POST", url: `/api/eval/conversations/${conversation_id}/messages`, payload: { text: "hello there" } });
    expect(msg.statusCode).toBe(200);
    expect(msg.json().messages).toEqual([]);
    const messages = await repo.listMessages(conversation_id);
    const customerMsgs = messages.filter((m) => m.role === "customer" && m.text === "hello there");
    expect(customerMsgs.length).toBe(1);
    const agentReplies = messages.filter((m) => m.role === "agent" && m.createdAt > customerMsgs[0]!.createdAt);
    expect(agentReplies.length).toBe(0);

    // hand back
    const hand = await app.inject({ method: "POST", url: `/api/ops/conversations/${conversation_id}/handback`, headers: { cookie } });
    expect(hand.statusCode).toBe(200);
    const stateAfterHand = await repo.getAgentState(conversation_id);
    expect(stateAfterHand?.opsPaused).toBe(false);
  });

  it("blocks human reply to opted-out customer and blocks takeover on opted-out", async () => {
    const { app, fake, repo } = await setup();
    fake.validApiKey = "tms_test_key_1";
    fake.seedNdr({ ndr_id: "N1", awb: "A1", brand: "Wakefit", reason_code: "COD_NOT_READY", customer: { name: "Kavya", phone: "9167021521", preferred_language: "en" } });
    const start = await app.inject({ method: "POST", url: "/api/eval/conversations", payload: { awb: "A1", tms_api_key: "tms_test_key_1" } });
    const { conversation_id } = start.json();
    const cookie = await login(app);

    // takeover then opt-out via customer STOP (agent path) - simulate by marking opted out directly
    await repo.markConversationOptedOut({ conversationId: conversation_id, tenantKey: (await repo.getConversation(conversation_id))!.tenantKey, at: new Date().toISOString(), source: "test" });

    const takeover = await app.inject({ method: "POST", url: `/api/ops/conversations/${conversation_id}/takeover`, headers: { cookie }, payload: {} });
    expect(takeover.statusCode).toBe(409);

    const human = await app.inject({ method: "POST", url: `/api/ops/conversations/${conversation_id}/messages`, headers: { cookie }, payload: { text: "Hello" } });
    expect(human.statusCode).toBe(409);
    expect(human.json().error.code).toBe("OPTED_OUT");
  });

  it("returns metrics", async () => {
    const { app, fake, repo } = await setup();
    fake.validApiKey = "tms_test_key_1";
    const attemptedAt = "2026-12-24T09:00:00.000Z";
    fake.seedNdr({ ndr_id: "N1", awb: "A1", brand: "Wakefit", reason_code: "ADDRESS_ISSUE", attempted_at: attemptedAt, customer: { name: "Kavya", phone: "9167021521", preferred_language: "en" } });
    const start = await app.inject({ method: "POST", url: "/api/eval/conversations", payload: { awb: "A1", tms_api_key: "tms_test_key_1" } });
    expect((await repo.getConversation(start.json().conversation_id))?.attemptedAt).toBe(attemptedAt);
    const cookie = await login(app);
    const res = await app.inject({ method: "GET", url: "/api/ops/metrics", headers: { cookie } });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.metrics).toBeTruthy();
    expect(typeof body.metrics.contacted).toBe("number");
    expect(typeof body.metrics.rescuedPct).toBe("number");
    expect(typeof body.metrics.contactRateWithin30MinPct).toBe("number");
    expect("medianAttemptToCreateDelayMinutes" in body.metrics).toBe(true);
    expect(body.metrics.tokenUsage).toBeTruthy();
  });
});
