import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { loadEnv } from "../../src/env.js";
import { PgRepo } from "../../src/db/pgRepo.js";
import { runMigrations } from "../../src/db/migrate.js";
import { TmsClientRegistry } from "../../src/tms/registry.js";
import { AgentLlmClient } from "../../src/agent/llmClient.js";
import type { AgentDeps } from "../../src/agent/stateMachine.js";
import { FakeLlmProvider, llmJson } from "../helpers/fakeLlm.js";
import { FakeTmsServer } from "../helpers/fakeTms.js";
import { startReminderWorker } from "../../src/reminders/worker.js";
import { maskString } from "../../src/lib/pii.js";
import { firstNonSundayInReattemptWindow, istDateString } from "../../src/lib/time.js";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const describeIf = TEST_DATABASE_URL ? describe : describe.skip;
const migrationsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../migrations");
const TEST_ENCRYPTION_SECRET = "test-only-encryption-secret-32chars";

function testEnv() {
  return loadEnv({
    DATABASE_URL: TEST_DATABASE_URL ?? "postgresql://user:password@localhost:5432/ndr_rescue",
    TMS_KEY_ENCRYPTION_SECRET: TEST_ENCRYPTION_SECRET,
    OPT_OUT_HASH_SECRET: "test-only-opt-out-hash-secret-32chars",
    EVAL_HOOKS_ENABLED: "true",
    LOG_LEVEL: "error",
    REMINDER_DELAY_SECONDS_OVERRIDE: "3600",
  });
}

describeIf("App integration (PgRepo + fake TMS + fake LLM)", () => {
  const schema = `test_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
  let repo: PgRepo;
  let fake: FakeTmsServer;
  let app: ReturnType<typeof buildApp>;

  beforeAll(async () => {
    await runMigrations(TEST_DATABASE_URL!, migrationsDir, { schema });
    repo = new PgRepo({ connectionString: TEST_DATABASE_URL!, schema });
    fake = new FakeTmsServer();
    const baseUrl = await fake.start();
    const tmsRegistry = new TmsClientRegistry({ baseUrl, maxPerMinute: 1000, sleep: async () => {} });
    const provider = new FakeLlmProvider([
      llmJson({ intent: "reattempt", extracted: { date: "2026-12-24", slot: "morning" } }),
      llmJson({ intent: "reattempt", extracted: { date: "2026-12-24", slot: "morning" } }),
      llmJson({ intent: "reattempt", extracted: { date: "2026-12-24", slot: "morning" } }),
      llmJson({ intent: "reattempt", extracted: { date: "2026-12-24", slot: "morning" } }),
    ]);
    const agentDeps: AgentDeps = { llm: new AgentLlmClient({ provider, primaryModel: "m", backoffMs: 0, sleep: async () => {} }) };
    app = buildApp({ env: testEnv(), repo, tmsRegistry, agentDeps, logger: false });
    await app.ready();
  }, 60_000);

  afterAll(async () => {
    if (app) await app.close();
    if (fake) await fake.stop();
    if (repo) {
      try {
        await repo.pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      } finally {
        await repo.close();
      }
    }
  }, 60_000);

  // Prints only non-secret diagnostics (never URL/key/PII, never raw error messages).
  async function dumpReminderDiagnostics(conversationId: string) {
    try {
      const dbNow = await repo.pool.query("SELECT now() AS db_now");
      const reminders = await repo.pool.query(
        `SELECT id, status, due_at, sent_at, attempts FROM reminders WHERE conversation_id=$1`,
        [conversationId],
      );
      const conv = await repo.getConversation(conversationId);
      const msgs = await repo.listMessages(conversationId);
      const state = await repo.getAgentState(conversationId);
      const awb = conv?.awb ?? "";
      const timeline = await repo.listTimeline(awb);
      console.error("REMINDER DIAGNOSTICS:", JSON.stringify({
        db_now: dbNow.rows[0]?.db_now,
        reminders: reminders.rows,
        conversation: { status: conv?.status, language: conv?.language },
        agent_state_language: state?.language ?? null,
        messages: msgs.map((m) => ({ role: m.role, language: m.language, text_masked: maskString(m.text) })),
        timeline_event_types: timeline.map((t) => t.eventType),
      }, null, 2));
    } catch {
      console.error("REMINDER DIAGNOSTICS FAILED");
    }
  }

  it("runs full flow: start -> messages -> ready_to_write -> ledger writeback -> closed reply -> one reminder -> STOP", { timeout: 30_000 }, async () => {
    fake.validApiKey = "k1";
    fake.seedNdr({ ndr_id: "NDR-PGAPP-1", awb: "AWB-PGAPP-1", brand: "Plum", reason_code: "CUSTOMER_NOT_REACHABLE", customer: { name: "Kavya", preferred_language: "en" } });

    const start = await app.inject({ method: "POST", url: "/api/eval/conversations", payload: { awb: "AWB-PGAPP-1", tms_api_key: "k1" } });
    expect(start.statusCode).toBe(200);
    const convId = start.json().conversation_id as string;

    // Several customer messages (collecting) then confirm to trigger writeback.
    const m1 = await app.inject({ method: "POST", url: `/api/eval/conversations/${convId}/messages`, payload: { text: "Tomorrow morning please" } });
    expect(m1.statusCode).toBe(200);

    // Make state deterministic for ready_to_write confirmation.
    const reattemptDate = firstNonSundayInReattemptWindow();
    const reattemptSlot = "morning" as const;
    const state = await repo.getAgentState(convId);
    expect(state).toBeTruthy();
    state!.collected = { ...(state!.collected ?? {}), date: reattemptDate, slot: reattemptSlot };
    state!.pendingAction = "reattempt";
    state!.state = "awaiting_confirmation";
    await repo.saveAgentTurn(state!, { conversationId: convId, model: "m", promptTokens: 0, completionTokens: 0, totalTokens: 0, fallbackUsed: false, handedOver: false, outcomeAction: "none" });

    const confirm = await app.inject({ method: "POST", url: `/api/eval/conversations/${convId}/messages`, payload: { text: "Yes, confirm" } });
    expect(confirm.statusCode).toBe(200);
    const confirmText = String(confirm.json().messages?.[0]?.text ?? "");
    const confirmOk = /confirmed|scheduled|booked/i.test(confirmText);
    if (!confirmOk) {
      const ledgerRows = await repo.listActionLedger(convId);
      const convRow = await repo.getConversation(convId);
      const tmsCalls = fake.calls.map((c) => ({ method: c.method, url: c.url, idempotencyKey: c.idempotencyKey, body: c.body }));
      const tmsAppliedWrites = fake.appliedWrites.map((c) => ({ method: c.method, url: c.url, idempotencyKey: c.idempotencyKey, body: c.body }));
      console.error("PG APP CONFIRM DIAGNOSTICS:", JSON.stringify({
        requested_date: reattemptDate,
        requested_slot: reattemptSlot,
        today_ist: istDateString(),
        conversation_status: convRow?.status ?? null,
        ledger_rows: ledgerRows.map((r) => ({ status: r.status, action_type: r.actionType, idempotency_key: r.id })),
        fake_tms_calls: tmsCalls,
        fake_tms_applied_writes: tmsAppliedWrites,
      }, null, 2));
    }
    expect(confirmText).toMatch(/confirmed|scheduled|booked/i);

    // Write-back went through ledger exactly once.
    const writes = fake.calls.filter((c) => c.method === "POST" && c.url.includes("/v1/shipments/AWB-PGAPP-1/reattempt"));
    expect(writes).toHaveLength(1);
    const ledger = await repo.getActionLedger(convId, "reattempt");
    expect(ledger?.status).toBe("succeeded");

    // Closed-conversation message gets polite already-handled reply and no second write.
    const afterClosed = await app.inject({ method: "POST", url: `/api/eval/conversations/${convId}/messages`, payload: { text: "Can I change it?" } });
    expect(afterClosed.statusCode).toBe(200);
    expect(afterClosed.json().messages[0].text).toMatch(/already been handled/i);
    const writesAfter = fake.calls.filter((c) => c.method === "POST" && c.url.includes("/v1/shipments/AWB-PGAPP-1/reattempt"));
    expect(writesAfter).toHaveLength(1);

    // One reminder on a separate conversation, then STOP (no second reminder).
    fake.seedNdr({ ndr_id: "NDR-PGAPP-2", awb: "AWB-PGAPP-2", brand: "Plum", reason_code: "CUSTOMER_NOT_REACHABLE", customer: { name: "Kavya", preferred_language: "en" } });
    const start2 = await app.inject({ method: "POST", url: "/api/eval/conversations", payload: { awb: "AWB-PGAPP-2", tms_api_key: "k1" } });
    expect(start2.statusCode).toBe(200);
    const convId2 = start2.json().conversation_id as string;
    await repo.scheduleReminder({ conversationId: convId2, tenantKey: (await repo.getConversation(convId2))!.tenantKey, awb: "AWB-PGAPP-2", dueAt: "2026-12-23T09:00:00Z" });

    const worker = startReminderWorker({ repo, intervalMs: 5, now: () => new Date("2026-12-23T10:00:00Z") });
    await new Promise((r) => setTimeout(r, 60));
    await worker.stop();

    const msgs = await repo.listMessages(convId2);
    const reminders = msgs.filter((m) => m.role === "agent" && m.text.toLowerCase().includes("not heard back"));
    if (reminders.length !== 1) await dumpReminderDiagnostics(convId2);
    expect(reminders).toHaveLength(1);
    expect((await repo.getConversation(convId2))?.status).toBe("ops_followup");

    // STOP: running worker again sends no second reminder.
    const worker2 = startReminderWorker({ repo, intervalMs: 5, now: () => new Date("2026-12-23T10:01:00Z") });
    await new Promise((r) => setTimeout(r, 60));
    await worker2.stop();
    const msgs2 = await repo.listMessages(convId2);
    const reminders2 = msgs2.filter((m) => m.role === "agent" && m.text.toLowerCase().includes("not heard back"));
    if (reminders2.length !== 1) await dumpReminderDiagnostics(convId2);
    expect(reminders2).toHaveLength(1);
  });
});
