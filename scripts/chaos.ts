import { FakeTmsServer } from "../tests/helpers/fakeTms.js";
import { InMemoryRepo } from "../src/db/memoryRepo.js";
import { TmsClientRegistry } from "../src/tms/registry.js";
import { executeWriteback } from "../src/writeback/execute.js";
import type { ConversationRecord } from "../src/db/repo.js";
import { encryptTmsKeyForConversation } from "../src/lib/tmsKeyStore.js";

const SECRET = "chaos-test-secret-32-chars-minimum!!";
const d = new Date(Date.now() + 5.5 * 3600_000); // tomorrow in IST; Monday if tomorrow is a Sunday
d.setUTCDate(d.getUTCDate() + 1);
if (d.getUTCDay() === 0) d.setUTCDate(d.getUTCDate() + 1);
const DATE = d.toISOString().slice(0, 10);

async function main() {
  const fake = new FakeTmsServer({
    random: Math.random,
  });
  fake.validApiKey = "chaos_key";
  const baseUrl = await fake.start();
  const repo = new InMemoryRepo();
  const tmsRegistry = new TmsClientRegistry({
    baseUrl,
    maxPerMinute: 100000,
    sleep: async () => {},
    random: Math.random,
  });

  const awb = "AWB-CHAOS";
  fake.seedNdr({ ndr_id: "NDR-CHAOS", awb, brand: "Plum", reason_code: "CUSTOMER_NOT_REACHABLE", customer: { name: "Test", preferred_language: "en" } });

  const { tenantKey, tmsKeyEncrypted } = encryptTmsKeyForConversation("chaos_key", SECRET);
  const conv = await repo.createConversation({
    tenantKey,
    tmsKeyEncrypted,
    awb,
    ndrId: "NDR-CHAOS",
    brand: "Plum",
    reasonCode: "CUSTOMER_NOT_REACHABLE",
    language: "en",
    existingAddress: null,
    openingText: "hi",
    openingLanguage: "en",
  });

  // Prepare ready_to_write state
  await repo.saveAgentTurn(
    {
      conversationId: conv.id,
      state: "ready_to_write",
      reasonCode: "CUSTOMER_NOT_REACHABLE",
      language: "en",
      collected: { date: DATE, slot: "morning" },
      pendingAction: "reattempt",
      askedFor: null,
      pincodeRetries: 0,
      redirectCount: 0,
      optedOut: false,
      handedOver: false,
      outcomeAction: "reattempt",
      outcomeStatus: "ready_to_write",
    },
    { conversationId: conv.id, model: "test", promptTokens: 0, completionTokens: 0, totalTokens: 0, fallbackUsed: false, handedOver: false, outcomeAction: "reattempt" },
  );

  const total = 60;
  let started = 0;
  const results = await Promise.all(
    Array.from({ length: total }, async (_, i) => {
      started++;
      // Randomly inject faults for this attempt window by toggling global fault.
      // We simulate chaos by flipping fault modes around the calls.
      const mode = i % 4;
      if (mode === 0) fake.setFault("POST", `/v1/shipments/${awb}/reattempt`, { status500: true });
      else if (mode === 1) fake.setFault("POST", `/v1/shipments/${awb}/reattempt`, { status429: true, retryAfterSeconds: 0 });
      else if (mode === 2) fake.setFault("POST", `/v1/shipments/${awb}/reattempt`, { dropAfterWrite: true });
      else fake.clearFault("POST", `/v1/shipments/${awb}/reattempt`);

      const freshConv = (await repo.getConversation(conv.id)) as ConversationRecord;
      try {
        return await executeWriteback(
          { repo, tmsRegistry, encryptionSecret: SECRET, now: () => new Date() },
          {
            conversation: freshConv,
            state: { reasonCode: freshConv.reasonCode, language: "en", phase: "ready_to_write", collected: { date: DATE, slot: "morning" }, pendingAction: "reattempt", askedFor: null, pincodeRetries: 0, redirectCount: 0, optedOut: false, handedOver: false },
            outcomeAction: "reattempt",
            collected: { date: DATE, slot: "morning" },
          },
        );
      } catch (err) {
        return { status: "thrown", error: String(err) } as any;
      }
    }),
  );

  // One final clear attempt after chaos to show ledger gates any late duplicate.
  fake.clearFault("POST", `/v1/shipments/${awb}/reattempt`);
  const freshConv = (await repo.getConversation(conv.id)) as ConversationRecord;
  await executeWriteback(
    { repo, tmsRegistry, encryptionSecret: SECRET, now: () => new Date() },
    {
      conversation: freshConv,
      state: { reasonCode: freshConv.reasonCode, language: "en", phase: "ready_to_write", collected: { date: DATE, slot: "morning" }, pendingAction: "reattempt", askedFor: null, pincodeRetries: 0, redirectCount: 0, optedOut: false, handedOver: false },
      outcomeAction: "reattempt",
      collected: { date: DATE, slot: "morning" },
    },
  ).catch(() => undefined);

  const applied = fake.appliedWrites.filter((w) => w.method === "POST" && w.url.includes("/reattempt"));
  const ledger = await repo.getActionLedger(conv.id, "reattempt");

  console.log(JSON.stringify({
    total_attempts: total + 1,
    tms_applied_reschedule_writes: applied.length,
    ledger_status: ledger?.status ?? null,
    ledger_id: ledger?.id ?? null,
    result_statuses: results.reduce((acc: Record<string, number>, r: any) => { const k = String(r?.status ?? "null"); acc[k] = (acc[k] ?? 0) + 1; return acc; }, {}),
  }, null, 2));

  if (applied.length !== 1) {
    console.error(`FAIL: expected exactly 1 applied reschedule, got ${applied.length}`);
    process.exit(1);
  }
  if (!ledger) {
    console.error("FAIL: missing ledger row");
    process.exit(1);
  }
  console.log("PASS: exactly one reschedule");
  await fake.stop();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
