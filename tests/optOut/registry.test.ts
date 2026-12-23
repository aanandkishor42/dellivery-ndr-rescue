import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadEnv } from "../../src/env.js";
import { InMemoryRepo } from "../../src/db/memoryRepo.js";
import { TmsClientRegistry } from "../../src/tms/registry.js";
import { AgentLlmClient } from "../../src/agent/llmClient.js";
import type { AgentDeps } from "../../src/agent/stateMachine.js";
import { FakeLlmProvider } from "../helpers/fakeLlm.js";
import { FakeTmsServer } from "../helpers/fakeTms.js";
import { customerHashFromPhone } from "../../src/lib/optOut.js";
import { ingestNdrItems, startNdrPoller } from "../../src/ingestion/ndr.js";
import { startReminderWorker } from "../../src/reminders/worker.js";

const TEST_ENCRYPTION_SECRET = "test-only-encryption-secret-32chars";
const HASH_SECRET = "test-only-opt-out-hash-secret-32chars";
const RAW_PHONE = "9167021521";
const FORMATTED_PHONE = "+91 91670 21521"; // normalises to the same hash as RAW_PHONE

function testEnv(overrides: Record<string, string> = {}) {
  return loadEnv({
    DATABASE_URL: "postgresql://user:password@localhost:5432/ndr_rescue",
    TMS_KEY_ENCRYPTION_SECRET: TEST_ENCRYPTION_SECRET,
    OPT_OUT_HASH_SECRET: HASH_SECRET,
    EVAL_HOOKS_ENABLED: "true",
    LOG_LEVEL: "error",
    REMINDER_DELAY_SECONDS_OVERRIDE: "3600",
    ...overrides,
  });
}

describe("durable opt-out registry", () => {
  const cleanups: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (cleanups.length) await cleanups.pop()!();
  });

  async function setup(overrides: Record<string, string> = {}) {
    const fake = new FakeTmsServer();
    const baseUrl = await fake.start();
    const repo = new InMemoryRepo();
    const tmsRegistry = new TmsClientRegistry({ baseUrl, maxPerMinute: 1000, sleep: async () => {} });
    // STOP is caught by pre-LLM guards; no LLM response is needed.
    const agentDeps: AgentDeps = {
      llm: new AgentLlmClient({
        provider: new FakeLlmProvider([]),
        primaryModel: "m",
        backoffMs: 0,
        sleep: async () => {},
      }),
    };
    const app = buildApp({ env: testEnv(overrides), repo, tmsRegistry, agentDeps, logger: false });
    await app.ready();
    cleanups.push(async () => {
      await app.close();
      await fake.stop();
    });
    return { app, fake, repo, tmsRegistry };
  }

  function seedNdr(fake: FakeTmsServer, awb: string, phone = RAW_PHONE, language = "en") {
    fake.seedNdr({
      ndr_id: `NDR-${awb}`,
      awb,
      brand: "Plum",
      reason_code: "CUSTOMER_NOT_REACHABLE",
      customer: { name: "Kavya", phone, preferred_language: language },
    });
  }

  async function startConversation(app: Awaited<ReturnType<typeof setup>>["app"], awb: string, apiKey = "k1") {
    const res = await app.inject({
      method: "POST",
      url: "/api/eval/conversations",
      payload: { awb, tms_api_key: apiKey },
    });
    expect(res.statusCode).toBe(200);
    return res.json() as { conversation_id: string; messages: Array<{ text: string }> };
  }

  const stopCases = [
    { label: "English", text: "STOP", awb: "AWB-STOP-EN", language: "en" },
    { label: "Hindi script", text: "संदेश बंद करो, मत भेजो", awb: "AWB-STOP-HI", language: "hi" },
    { label: "Roman Hindi", text: "stop bhejna band karo", awb: "AWB-STOP-HINGLISH", language: "hinglish" },
    { label: "Tamil", text: "இனி அனுப்பாதீர்கள்", awb: "AWB-STOP-TA", language: "ta" },
  ];

  it.each(stopCases)(
    "STOP in $label calls /opt-out only, stores HMAC hash, closes opted_out with opt_out timeline and no reply after STOP",
    async ({ text, awb, language }) => {
      const { app, fake, repo } = await setup();
      fake.validApiKey = "k1";
      seedNdr(fake, awb, RAW_PHONE, language);
      const start = await startConversation(app, awb);
      expect(start.messages).toHaveLength(1);

      const res = await app.inject({
        method: "POST",
        url: `/api/eval/conversations/${start.conversation_id}/messages`,
        payload: { text },
      });
      expect(res.statusCode).toBe(200);

      const posts = fake.calls.filter((c) => c.method === "POST");
      expect(posts.filter((c) => c.url.includes("/opt-out"))).toHaveLength(1);
      expect(posts.some((c) => c.url.includes("/rto"))).toBe(false);

      const conv = (await repo.getConversation(start.conversation_id))!;
      expect(conv.status).toBe("opted_out");
      const timeline = await repo.listTimeline(awb, conv.tenantKey);
      expect(timeline.some((t) => t.eventType === "opt_out")).toBe(true);
      expect((await repo.getAgentState(start.conversation_id))?.optedOut).toBe(true);

      const hash = customerHashFromPhone(RAW_PHONE, HASH_SECRET)!;
      expect(await repo.isOptedOut(conv.tenantKey, hash)).toBe(true);
      expect([...repo.optOuts.values()][0]).toMatchObject({
        tenantKey: conv.tenantKey,
        customerHash: hash,
        awb,
        sourceConversationId: start.conversation_id,
        source: "stop",
      });

      // No raw phone number anywhere in persisted repo state.
      const snapshot = JSON.stringify({
        conversations: [...repo.conversations.values()],
        messages: repo.messages,
        timeline: repo.timeline,
        actions: [...repo.actions.values()],
        reminders: [...repo.reminders.values()],
        agentStates: [...repo.agentStates.values()],
        optOuts: [...repo.optOuts.values()],
      });
      expect(snapshot).not.toContain(RAW_PHONE);

      // (a) any further customer message in the same conversation gets NO agent reply.
      const agentBefore = (await repo.listMessages(start.conversation_id)).filter((m) => m.role === "agent").length;
      const after = await app.inject({
        method: "POST",
        url: `/api/eval/conversations/${start.conversation_id}/messages`,
        payload: { text: "Hello, can we reschedule?" },
      });
      expect(after.json()).toEqual({ messages: [] });
      expect((await repo.listMessages(start.conversation_id)).filter((m) => m.role === "agent")).toHaveLength(agentBefore);
    },
  );

  it("new NDR for an opted-out customer (same tenant, normalised phone) gets no opening message", async () => {
    const { app, fake, repo } = await setup(); // no validApiKey restriction: multiple tenant keys allowed
    seedNdr(fake, "AWB-FIRST", RAW_PHONE);
    const first = await startConversation(app, "AWB-FIRST", "k1");
    const stop = await app.inject({
      method: "POST",
      url: `/api/eval/conversations/${first.conversation_id}/messages`,
      payload: { text: "STOP" },
    });
    expect(stop.statusCode).toBe(200);
    const optOutCallsBefore = fake.calls.filter((c) => c.method === "POST" && c.url.includes("/opt-out")).length;

    // (b) fresh AWB with the same customer in a differently formatted phone number.
    seedNdr(fake, "AWB-SECOND", FORMATTED_PHONE);
    const second = await startConversation(app, "AWB-SECOND", "k1");
    expect(typeof second.conversation_id).toBe("string");
    expect(second.messages).toEqual([]);
    expect((await repo.getConversation(second.conversation_id))?.status).toBe("opted_out");
    expect((await repo.listMessages(second.conversation_id)).filter((m) => m.role === "agent")).toHaveLength(0);
    expect(fake.calls.filter((c) => c.method === "POST" && c.url.includes("/opt-out"))).toHaveLength(optOutCallsBefore);
    expect(fake.calls.some((c) => c.method === "POST" && c.url.includes("/rto"))).toBe(false);

    // Different tenant is unaffected (registry is tenant-scoped).
    seedNdr(fake, "AWB-OTHER-TENANT", RAW_PHONE);
    const other = await startConversation(app, "AWB-OTHER-TENANT", "k2");
    expect(other.messages).toHaveLength(1);
    expect((await repo.getConversation(other.conversation_id))?.status).toBe("awaiting_customer");
  });

  it("treats a TMS shipment with opted_out=true as opted out", async () => {
    const { app, fake, repo } = await setup();
    fake.validApiKey = "k1";
    seedNdr(fake, "AWB-TMS-OPT", RAW_PHONE);
    fake.seedShipment({ awb: "AWB-TMS-OPT", opted_out: true });

    const start = await startConversation(app, "AWB-TMS-OPT");
    expect(start.messages).toEqual([]);
    const conv = (await repo.getConversation(start.conversation_id))!;
    expect(conv.status).toBe("opted_out");
    const hash = customerHashFromPhone(RAW_PHONE, HASH_SECRET)!;
    expect(await repo.isOptedOut(conv.tenantKey, hash)).toBe(true);
    expect((await repo.listTimeline("AWB-TMS-OPT", conv.tenantKey)).some((t) => t.eventType === "opt_out")).toBe(true);
  });

  it("reminder worker skips and cancels reminders for opted-out customers", async () => {
    const { app, fake, repo } = await setup();
    fake.validApiKey = "k1";
    seedNdr(fake, "AWB-REM-STOP", RAW_PHONE);
    const start = await startConversation(app, "AWB-REM-STOP");
    const stop = await app.inject({
      method: "POST",
      url: `/api/eval/conversations/${start.conversation_id}/messages`,
      payload: { text: "STOP" },
    });
    expect(stop.statusCode).toBe(200);

    // Even if a due reminder exists for another conversation of the same customer,
    // it must never be sent (and must be cancelled).
    const stoppedConv = (await repo.getConversation(start.conversation_id))!;
    const hash = customerHashFromPhone(RAW_PHONE, HASH_SECRET)!;
    const extra = await repo.createConversation({
      tenantKey: stoppedConv.tenantKey,
      tmsKeyEncrypted: "enc",
      awb: "AWB-REM-EXTRA",
      reasonCode: "CUSTOMER_NOT_REACHABLE",
      customerHash: hash,
      openingText: "hi",
      openingLanguage: "en",
    });
    await repo.scheduleReminder({
      conversationId: extra.id,
      tenantKey: extra.tenantKey,
      awb: extra.awb,
      dueAt: "2026-12-23T09:00:00Z",
    });

    const worker = startReminderWorker({ repo, intervalMs: 5, now: () => new Date("2026-12-23T10:00:00Z") });
    await new Promise((r) => setTimeout(r, 40));
    await worker.stop();

    const sent = (await repo.listMessages(extra.id)).filter((m) => m.role === "agent" && m.text.toLowerCase().includes("not heard back"));
    expect(sent).toHaveLength(0);
    expect([...repo.reminders.values()].find((r) => r.conversationId === extra.id)?.status).toBe("cancelled");
    expect((await repo.listMessages(start.conversation_id)).some((m) => m.role === "agent" && m.text.toLowerCase().includes("not heard back"))).toBe(false);
  });

  it("poller and webhook do not ingest NDRs for opted-out customers", async () => {
    const { app, fake, repo, tmsRegistry } = await setup({
      NDR_WEBHOOK_SECRET: "test-webhook-secret",
      NDR_POLL_TENANT_API_KEY: "k1",
    });
    fake.validApiKey = "k1";
    seedNdr(fake, "AWB-WEB-1", RAW_PHONE);
    const first = await startConversation(app, "AWB-WEB-1");
    const stop = await app.inject({
      method: "POST",
      url: `/api/eval/conversations/${first.conversation_id}/messages`,
      payload: { text: "STOP" },
    });
    expect(stop.statusCode).toBe(200);

    // Webhook item for the same customer, formatted differently.
    seedNdr(fake, "AWB-WEB-2", FORMATTED_PHONE);
    const webhook = await app.inject({
      method: "POST",
      url: "/api/ndr/webhook",
      headers: { "x-ndr-webhook-secret": "test-webhook-secret" },
      payload: {
        ndr_id: "NDR-AWB-WEB-2",
        awb: "AWB-WEB-2",
        brand: "Plum",
        reason_code: "ADDRESS_ISSUE",
        customer: { name: "Kavya", phone: FORMATTED_PHONE },
      },
    });
    expect(webhook.statusCode).toBe(200);
    expect(webhook.json()).toMatchObject({ ok: true, inserted: 0 });
    const webhookTimeline = await repo.listTimeline("AWB-WEB-2");
    expect(webhookTimeline.some((t) => t.eventType === "ndr_received")).toBe(false);

    // Direct poller ingest path.
    const polled = await ingestNdrItems(repo, "k1", [fake.ndrEvents.get("AWB-WEB-2")!], "poll", {
      optOutHashSecret: HASH_SECRET,
    });
    expect(polled.inserted).toBe(0);

    // startNdrPoller with the fake feed containing the opted-out NDR.
    const poller = startNdrPoller({
      repo,
      tmsRegistry,
      tenantApiKey: "k1",
      optOutHashSecret: HASH_SECRET,
      intervalMs: 20,
      logger: { info: () => {}, error: () => {} },
    });
    await new Promise((r) => setTimeout(r, 60));
    poller.stop();
    expect((await repo.listTimeline("NDR-AWB-WEB-2", "tenant-poller")).length).toBe(0);
    expect((await repo.listTimeline("AWB-WEB-2")).some((t) => t.eventType === "ndr_received")).toBe(false);
  });
});
