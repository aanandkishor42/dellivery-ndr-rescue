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
// Pinned IST Saturday 2026-12-26; tomorrow is Sunday 2026-12-27.
const SATURDAY = new Date("2026-12-26T06:30:00Z");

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

describe("chat route: Sunday proposal + single write after yes", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });

  async function setup(llmResponses: string[]) {
    const fake = new FakeTmsServer();
    const baseUrl = await fake.start();
    const repo = new InMemoryRepo();
    const tmsRegistry = new TmsClientRegistry({ baseUrl, maxPerMinute: 1000, sleep: async () => {}, now: () => SATURDAY });
    const provider = new FakeLlmProvider(llmResponses);
    const llm = new AgentLlmClient({ provider, primaryModel: "model-primary", backoffMs: 0, sleep: async () => {} });
    const agentDeps: AgentDeps = { llm };
    const app = buildApp({ env: testEnv(baseUrl), repo, tmsRegistry, agentDeps, logger: false, now: () => SATURDAY });
    await app.ready();
    cleanups.push(async () => { await app.close(); await fake.stop(); });
    return { fake, repo, app, provider };
  }

  async function startConversation(app: Awaited<ReturnType<typeof setup>>["app"]) {
    const session = await app.inject({ method: "POST", url: "/api/chat/demo/session", payload: {} });
    expect(session.statusCode).toBe(200);
    const sid = session.json().demoSessionId as string;
    const start = await app.inject({ method: "POST", url: "/api/chat/demo/conversations", payload: { demoSessionId: sid, awb: "AWB-SUN" } });
    expect(start.statusCode).toBe(200);
    return start.json().conversation_id as string;
  }

  function replyText(res: { json: () => any }): string {
    const body = res.json();
    return String(body.messages?.[0]?.text ?? body.replyText ?? "");
  }

  it("requests tomorrow (Sunday) -> proposes Monday; one explicit yes books exactly one reattempt", async () => {
    const { fake, repo, app, provider } = await setup([
      llmJson({ intent: "reattempt", detected_language: "en", extracted: { date: "2026-12-27", slot: "afternoon" }, reply_text: "OK" }),
    ]);
    fake.validApiKey = "tms_test_key_1";
    fake.seedNdr({ ndr_id: "NDR-SUN", awb: "AWB-SUN", brand: "Plum", reason_code: "CUSTOMER_NOT_REACHABLE", customer: { name: "Kavya", preferred_language: "en" } });
    const convId = await startConversation(app);

    const proposal = await app.inject({
      method: "POST",
      url: `/api/chat/conversations/${convId}/messages`,
      payload: { text: "I was travelling. Deliver tomorrow in the afternoon please" },
    });
    expect(proposal.statusCode).toBe(200);
    const proposalText = replyText(proposal);
    expect(proposalText).toMatch(/sunday/i);
    expect(proposalText).toContain("2026-12-28");
    expect(proposalText).toContain("afternoon");
    expect(proposalText).toMatch(/yes/i);
    expect(proposalText).not.toMatch(/confirmed|as scheduled|booked/i);
    expect(fake.calls.filter((c) => c.method === "POST" && c.url.includes("/reattempt"))).toHaveLength(0);
    const stateBeforeYes = await repo.getAgentState(convId);
    expect(stateBeforeYes?.state).toBe("awaiting_confirmation");
    expect(stateBeforeYes?.pendingAction).toBe("reattempt");
    expect(stateBeforeYes?.collected).toMatchObject({ date: "2026-12-28", slot: "afternoon" });

    const yes = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "Yes, correct" } });
    expect(yes.statusCode).toBe(200);
    expect(provider.requests.length).toBe(1); // confirmation handled in code

    const reattemptCalls = fake.calls.filter((c) => c.method === "POST" && c.url.includes("/reattempt"));
    expect(reattemptCalls).toHaveLength(1);
    expect(reattemptCalls[0].body).toMatchObject({ date: "2026-12-28", slot: "afternoon" });
    expect(fake.appliedWrites).toHaveLength(1);
    expect(fake.shipments.get("AWB-SUN")?.next_attempt).toMatchObject({ date: "2026-12-28", slot: "afternoon" });
    const ledger = await repo.listActionLedger(convId);
    expect(ledger.filter((r) => r.status === "succeeded")).toHaveLength(1);
    expect(replyText(yes)).toMatch(/confirmed/i); // writeback success reply is allowed to say so
  });

  it("'Yes, correct' with nothing pending asks for day/slot and never claims confirmation or writes", async () => {
    const { fake, repo, app, provider } = await setup([]);
    fake.validApiKey = "tms_test_key_1";
    fake.seedNdr({ ndr_id: "NDR-YES", awb: "AWB-SUN", brand: "Plum", reason_code: "CUSTOMER_NOT_REACHABLE", customer: { name: "Kavya", preferred_language: "en" } });
    const convId = await startConversation(app);

    const yes = await app.inject({ method: "POST", url: `/api/chat/conversations/${convId}/messages`, payload: { text: "Yes, correct" } });
    expect(yes.statusCode).toBe(200);
    expect(provider.requests.length).toBe(0);
    const text = replyText(yes);
    expect(text).toMatch(/day/i);
    expect(text).toMatch(/slot/i);
    expect(text).not.toMatch(/confirmed|as scheduled|booked|thank you for confirming/i);
    expect(fake.calls.filter((c) => c.method === "POST" && c.url.includes("/reattempt"))).toHaveLength(0);
    expect(fake.appliedWrites).toHaveLength(0);
    expect(await repo.listActionLedger(convId)).toHaveLength(0);
    const state = await repo.getAgentState(convId);
    expect(state?.state).toBe("collecting");
    expect(state?.pendingAction).toBeNull();
  });
});
