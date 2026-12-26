import { describe, expect, it } from "vitest";
import { InMemoryRepo } from "../../src/db/memoryRepo.js";
import { startReminderWorker } from "../../src/reminders/worker.js";
import { buildApp } from "../../src/app.js";
import { loadEnv } from "../../src/env.js";
import { TmsClientRegistry } from "../../src/tms/registry.js";
import { AgentLlmClient } from "../../src/agent/llmClient.js";
import type { AgentDeps } from "../../src/agent/stateMachine.js";
import { FakeLlmProvider, llmJson } from "../helpers/fakeLlm.js";
import { FakeTmsServer } from "../helpers/fakeTms.js";

const TEST_ENCRYPTION_SECRET = "test-only-encryption-secret-32chars";

// Repo wrapper that flips the conversation to resolved right after a reminder is claimed.
class ResolvedAfterClaimRepo extends InMemoryRepo {
  async claimDueReminders(nowIso: string, limit: number) {
    const due = await super.claimDueReminders(nowIso, limit);
    for (const r of due) {
      await this.markConversationResolved({
        conversationId: r.conversationId,
        tenantKey: r.tenantKey,
        resolvedAt: new Date().toISOString(),
      });
    }
    return due;
  }
}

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

describe("P4 reminders", () => {
  it("sends exactly one reminder and marks ops_followup (not handed_over)", async () => {
    const repo = new InMemoryRepo();
    const conv = await repo.createConversation({
      tenantKey: "t1",
      tmsKeyEncrypted: "enc",
      awb: "AWB-R1",
      reasonCode: "CUSTOMER_NOT_REACHABLE",
      language: "en",
      openingText: "hi",
      openingLanguage: "en",
    });
    await repo.scheduleReminder({ conversationId: conv.id, tenantKey: "t1", awb: "AWB-R1", dueAt: "2026-12-23T09:00:00Z" });

    const w = startReminderWorker({ repo, intervalMs: 5, now: () => new Date("2026-12-23T10:00:00Z") });
    await new Promise((r) => setTimeout(r, 40));
    await w.stop();

    const msgs = await repo.listMessages(conv.id);
    const reminders = msgs.filter((m) => m.role === "agent" && m.text.toLowerCase().includes("not heard back"));
    expect(reminders).toHaveLength(1);
    const c = await repo.getConversation(conv.id);
    expect(c?.status).toBe("ops_followup");
    const state = await repo.getAgentState(conv.id);
    expect(state?.handedOver).toBe(false);

    // No second reminder sent
    const w2 = startReminderWorker({ repo, intervalMs: 5, now: () => new Date("2026-12-23T10:01:00Z") });
    await new Promise((r) => setTimeout(r, 40));
    await w2.stop();
    const msgs2 = await repo.listMessages(conv.id);
    const reminders2 = msgs2.filter((m) => m.role === "agent" && m.text.toLowerCase().includes("not heard back"));
    expect(reminders2).toHaveLength(1);
  });

  it("after reminder is sent, customer reply resumes normal agent flow", async () => {
    const fake = new FakeTmsServer();
    const baseUrl = await fake.start();
    const repo = new InMemoryRepo();
    const tmsRegistry = new TmsClientRegistry({ baseUrl, maxPerMinute: 1000, sleep: async () => {} });
    const provider = new FakeLlmProvider([
      llmJson({ intent: "reattempt", extracted: { date: "2026-12-24", slot: "morning" } }),
    ]);
    const agentDeps: AgentDeps = { llm: new AgentLlmClient({ provider, primaryModel: "m", backoffMs: 0, sleep: async () => {} }) };
    const app = buildApp({ env: testEnv(), repo, tmsRegistry, agentDeps, logger: false });
    await app.ready();

    fake.validApiKey = "k1";
    fake.seedNdr({ ndr_id: "NDR-R2", awb: "AWB-R2", brand: "Plum", reason_code: "CUSTOMER_NOT_REACHABLE", customer: { name: "Kavya", preferred_language: "en" } });
    const start = await app.inject({ method: "POST", url: "/api/eval/conversations", payload: { awb: "AWB-R2", tms_api_key: "k1" } });
    const convId = start.json().conversation_id as string;

    // Simulate reminder already sent.
    await repo.markConversationOpsFollowup({ conversationId: convId, tenantKey: (await repo.getConversation(convId))!.tenantKey, reason: "reminder_sent_ops_followup" });

    // Customer replies after reminder -> agent should answer normally (not blocked).
    const res = await app.inject({ method: "POST", url: `/api/eval/conversations/${convId}/messages`, payload: { text: "Tomorrow morning works" } });
    expect(res.statusCode).toBe(200);
    const text = res.json().messages[0].text as string;
    expect(text).not.toMatch(/already been handled/i);
    expect(text.length).toBeGreaterThan(0);

    const conv = await repo.getConversation(convId);
    expect(conv?.status).not.toBe("handed_over");
    expect(conv?.status).not.toBe("ops_followup"); // resumed normal flow

    await app.close();
    await fake.stop();
  });

  it("claimed reminder is skipped and cancelled when the conversation is resolved before send", async () => {
    const repo = new ResolvedAfterClaimRepo();
    const conv = await repo.createConversation({
      tenantKey: "t1",
      tmsKeyEncrypted: "enc",
      awb: "AWB-RACE",
      reasonCode: "CUSTOMER_NOT_REACHABLE",
      language: "en",
    });
    await repo.scheduleReminder({ conversationId: conv.id, tenantKey: "t1", awb: "AWB-RACE", dueAt: "2026-12-23T09:00:00Z" });

    // The wrapper flips the conversation to resolved right after the claim,
    // i.e. after the worker has claimed the reminder but before it sends.
    const w = startReminderWorker({ repo, intervalMs: 5, now: () => new Date("2026-12-23T10:00:00Z") });
    await new Promise((r) => setTimeout(r, 40));
    await w.stop();

    // No reminder message was appended.
    const msgs = await repo.listMessages(conv.id);
    expect(msgs.filter((m) => m.role === "agent")).toHaveLength(0);
    // No reminder_sent timeline event (no markReminderSent side effects).
    const tl = await repo.listTimeline("AWB-RACE", "t1");
    expect(tl.filter((e) => e.eventType === "reminder_sent")).toHaveLength(0);
    // The reminder was cancelled, not sent.
    expect(await repo.claimDueReminders("2026-12-23T10:00:00Z", 10)).toEqual([]);
  });
});
