import { describe, expect, it } from "vitest";
import { InMemoryRepo } from "../../src/db/memoryRepo.js";

async function createConv(repo: InMemoryRepo, awb: string) {
  return repo.createConversation({
    tenantKey: "tenant-metrics",
    tmsKeyEncrypted: "enc",
    awb,
    reasonCode: "CUSTOMER_NOT_REACHABLE",
    openingText: "hi",
  });
}

function setAttemptedAtMinutesBeforeCreation(repo: InMemoryRepo, id: string, minutes: number) {
  const conv = repo.conversations.get(id)!;
  conv.attemptedAt = new Date(Date.parse(conv.createdAt) - minutes * 60_000).toISOString();
}

describe("ops metrics: contact rate within 30 minutes of NDR attempted_at", () => {
  it("counts conversations started 0..30 minutes after attempted_at and reports median delay", async () => {
    const repo = new InMemoryRepo();
    const a = await createConv(repo, "A");
    setAttemptedAtMinutesBeforeCreation(repo, a.id, 10); // within 30
    const b = await createConv(repo, "B");
    setAttemptedAtMinutesBeforeCreation(repo, b.id, 30); // exactly 30 => within
    const c = await createConv(repo, "C");
    setAttemptedAtMinutesBeforeCreation(repo, c.id, 30.1); // > 30 => late
    const d = await createConv(repo, "D");
    setAttemptedAtMinutesBeforeCreation(repo, d.id, -5); // created before attempted_at => excluded
    await createConv(repo, "E"); // no attempted_at => excluded
    // A customer message must not affect the rate (definition uses created_at vs attempted_at).
    await repo.appendMessage({ conversationId: c.id, tenantKey: c.tenantKey, role: "customer", text: "hello" });

    const metrics = await repo.getOpsMetrics({});
    expect(metrics.contactRateWithin30MinPct).toBeCloseTo((2 / 5) * 100, 6);
    // delays: [-5, 10, 30, 30.1] => median (10 + 30) / 2
    expect(metrics.medianAttemptToCreateDelayMinutes).toBeCloseTo(20, 6);
  });

  it("reports 0 rate and null median when no attempted_at is stored, and honours date range", async () => {
    const repo = new InMemoryRepo();
    const a = await createConv(repo, "A");
    repo.conversations.get(a.id)!.createdAt = "2026-01-01T00:00:00.000Z";

    let metrics = await repo.getOpsMetrics({});
    expect(metrics.contactRateWithin30MinPct).toBe(0);
    expect(metrics.medianAttemptToCreateDelayMinutes).toBeNull();

    const b = await createConv(repo, "B");
    repo.conversations.get(b.id)!.createdAt = "2026-02-01T00:00:00.000Z";
    setAttemptedAtMinutesBeforeCreation(repo, b.id, 4);

    metrics = await repo.getOpsMetrics({
      dateFrom: "2026-02-01T00:00:00.000Z",
      dateTo: "2026-02-02T00:00:00.000Z",
    });
    expect(metrics.contactRateWithin30MinPct).toBe(100);
    expect(metrics.medianAttemptToCreateDelayMinutes).toBeCloseTo(4, 6);
  });
});
