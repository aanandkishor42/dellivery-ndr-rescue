import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { PgRepo } from "../../src/db/pgRepo.js";
import { runMigrations } from "../../src/db/migrate.js";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const enabled = Boolean(TEST_DATABASE_URL);

const describeIf = enabled ? describe : describe.skip;

describeIf("PgRepo (real Postgres integration)", () => {
  const schema = `test_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
  let repo: PgRepo;
  const migrationsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../migrations");

  beforeAll(async () => {
    await runMigrations(TEST_DATABASE_URL!, migrationsDir, { schema });
    repo = new PgRepo({ connectionString: TEST_DATABASE_URL!, schema });
  }, 60_000);

  afterAll(async () => {
    if (repo) {
      // Clean up isolated schema.
      await repo.pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await repo.close();
    }
  }, 30_000);

  async function seedConversation(awb: string) {
    return repo.createConversation({
      tenantKey: "tenant-pg",
      tmsKeyEncrypted: "enc-test",
      awb,
      ndrId: `NDR-${awb}`,
      reasonCode: "CUSTOMER_NOT_REACHABLE",
      brand: "Plum",
      language: "en",
      openingText: "hi",
      openingLanguage: "en",
    });
  }

  it("applies migrations and supports ledger insert-before-call + unique logical-action index", async () => {
    const conv = await seedConversation("AWB-PG-1");
    const inserted = await repo.insertActionLedgerPending({
      id: "key-1",
      tenantKey: conv.tenantKey,
      conversationId: conv.id,
      awb: conv.awb,
      actionType: "reattempt",
      normalizedPayload: { date: "2026-12-24", slot: "morning" },
      status: "pending",
    });
    expect(inserted.status).toBe("pending");
    expect(inserted.id).toBe("key-1");

    // Same logical action (conversation+actionType) must not create a second row.
    const again = await repo.insertActionLedgerPending({
      id: "key-2-different",
      tenantKey: conv.tenantKey,
      conversationId: conv.id,
      awb: conv.awb,
      actionType: "reattempt",
      normalizedPayload: { date: "2026-12-25", slot: "afternoon" },
      status: "pending",
    });
    expect(again.id).toBe("key-1");
    expect(again.status).toBe("pending");

    // Raw DB: only one logical row exists.
    const count = await repo.pool.query(
      `SELECT COUNT(*)::int AS c FROM actions_ledger WHERE conversation_id = $1 AND action_type = 'reattempt'`,
      [conv.id],
    );
    expect(count.rows[0].c).toBe(1);

    // The unique index exists.
    const idx = await repo.pool.query(
      `SELECT 1 FROM pg_indexes WHERE schemaname = $1 AND indexname = 'ux_actions_ledger_conversation_action'`,
      [schema],
    );
    expect(idx.rowCount).toBe(1);
  });

  it("saveAgentTurn preserves resolved status", async () => {
    const conv = await seedConversation("AWB-PG-2");
    await repo.markConversationResolved({ conversationId: conv.id, tenantKey: conv.tenantKey, resolvedAt: new Date().toISOString() });
    const before = await repo.getConversation(conv.id);
    expect(before?.status).toBe("resolved");

    await repo.saveAgentTurn(
      {
        conversationId: conv.id,
        state: "opened",
        reasonCode: conv.reasonCode,
        language: "en",
        collected: {},
        pendingAction: null,
        askedFor: null,
        pincodeRetries: 0,
        redirectCount: 0,
        optedOut: false,
        handedOver: false,
        outcomeAction: null,
        outcomeStatus: null,
        writebackStatus: null,
        lastActionType: null,
        lastActionIdempotencyKey: null,
      },
      {
        conversationId: conv.id,
        model: "test-model",
        promptTokens: 1,
        completionTokens: 1,
        totalTokens: 2,
        fallbackUsed: false,
        handedOver: false,
        outcomeAction: null,
      },
    );

    const after = await repo.getConversation(conv.id);
    expect(after?.status).toBe("resolved");
  });

  it("appends timeline events", async () => {
    const conv = await seedConversation("AWB-PG-3");
    await repo.appendTimelineEvent({
      tenantKey: conv.tenantKey,
      conversationId: conv.id,
      awb: conv.awb,
      eventType: "tms_call",
      detail: { method: "POST", path: "/v1/shipments/AWB-PG-3/reattempt", status: 200 },
    });
    await repo.appendTimelineEvent({
      tenantKey: conv.tenantKey,
      conversationId: conv.id,
      awb: conv.awb,
      eventType: "writeback_result",
      detail: { status: "succeeded" },
    });
    const timeline = await repo.listTimeline(conv.awb, conv.tenantKey);
    expect(timeline.map((t) => t.eventType)).toEqual(["tms_call", "writeback_result"]);
  });

  it("claims due reminders with FOR UPDATE SKIP LOCKED", async () => {
    const conv = await seedConversation("AWB-PG-4");
    const dueAt = new Date(Date.now() - 60_000).toISOString();
    await repo.scheduleReminder({ conversationId: conv.id, tenantKey: conv.tenantKey, awb: conv.awb, dueAt });

    // Lock the pending row in a separate transaction to simulate concurrent worker.
    const locker = await repo.pool.connect();
    await locker.query("BEGIN");
    const locked = await locker.query(
      `SELECT id FROM reminders WHERE conversation_id = $1 AND status='pending' FOR UPDATE`,
      [conv.id],
    );
    expect(locked.rowCount).toBe(1);

    // While locked, a concurrent claim must skip it (SKIP LOCKED) and return nothing.
    const claimedWhileLocked = await repo.claimDueReminders(new Date().toISOString(), 10);
    expect(claimedWhileLocked.find((r) => r.conversationId === conv.id)).toBeUndefined();

    await locker.query("ROLLBACK");

    // After unlock, claim returns it.
    const claimed = await repo.claimDueReminders(new Date().toISOString(), 10);
    expect(claimed.find((r) => r.conversationId === conv.id)).toBeTruthy();

    // Marking sent means it won't be claimed again.
    const r = claimed.find((x) => x.conversationId === conv.id)!;
    await repo.markReminderSent({ id: r.id, sentAt: new Date().toISOString(), messageId: 1 });
    const claimedAgain = await repo.claimDueReminders(new Date().toISOString(), 10);
    expect(claimedAgain.find((x) => x.conversationId === conv.id)).toBeUndefined();
  });
});
