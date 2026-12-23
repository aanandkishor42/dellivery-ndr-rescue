import { describe, expect, it } from "vitest";
import { InMemoryRepo } from "../../src/db/memoryRepo.js";
import { startReminderWorker } from "../../src/reminders/worker.js";

describe("P4 reminders", () => {
  it("sends exactly one reminder and marks for ops follow-up", async () => {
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
    await repo.scheduleReminder({ conversationId: conv.id, tenantKey: "t1", awb: "AWB-R1", dueAt: new Date(Date.now() - 1000).toISOString() });

    const worker = startReminderWorker({ repo, intervalMs: 10_000, now: () => new Date("2026-12-23T10:00:00Z") });
    // run tick manually by waiting a moment is flaky; instead call internal behavior via worker timing not exposed.
    // Simpler: directly invoke the logic by starting and stopping after a short delay.
    await new Promise((r) => setTimeout(r, 50));
    // The worker ticks on interval, not immediately; so trigger by using a very small interval.
    worker.stop();

    // Deterministic: use a fresh worker with tiny interval.
    const repo2 = new InMemoryRepo();
    const conv2 = await repo2.createConversation({ tenantKey: "t1", tmsKeyEncrypted: "enc", awb: "AWB-R2", reasonCode: "CUSTOMER_NOT_REACHABLE", language: "en", openingText: "hi", openingLanguage: "en" });
    await repo2.scheduleReminder({ conversationId: conv2.id, tenantKey: "t1", awb: "AWB-R2", dueAt: "2026-12-23T09:00:00Z" });
    const w2 = startReminderWorker({ repo: repo2, intervalMs: 5, now: () => new Date("2026-12-23T10:00:00Z") });
    await new Promise((r) => setTimeout(r, 40));
    w2.stop();

    const msgs = await repo2.listMessages(conv2.id);
    const reminders = msgs.filter((m) => m.role === "agent" && m.text.toLowerCase().includes("not heard back"));
    expect(reminders).toHaveLength(1);
    const c = await repo2.getConversation(conv2.id);
    expect(c?.status).toBe("handed_over");
    // No second reminder sent
    const w3 = startReminderWorker({ repo: repo2, intervalMs: 5, now: () => new Date("2026-12-23T10:01:00Z") });
    await new Promise((r) => setTimeout(r, 40));
    w3.stop();
    const msgs2 = await repo2.listMessages(conv2.id);
    const reminders2 = msgs2.filter((m) => m.role === "agent" && m.text.toLowerCase().includes("not heard back"));
    expect(reminders2).toHaveLength(1);
  });
});
