import crypto from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { InMemoryRepo } from "../../src/db/memoryRepo.js";
import { PgRepo } from "../../src/db/pgRepo.js";
import { runMigrations } from "../../src/db/migrate.js";
import type { ConversationRepo } from "../../src/db/repo.js";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const migrationsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../migrations");

function defineRepoContract(
  name: string,
  setup: () => Promise<{ repo: ConversationRepo; cleanup: () => Promise<void> }>,
  hookTimeout = 60_000,
) {
  describe(name, () => {
    let repo: ConversationRepo;
    let cleanup: () => Promise<void>;

    beforeAll(async () => {
      const s = await setup();
      repo = s.repo;
      cleanup = s.cleanup;
    }, hookTimeout);

    afterAll(async () => {
      if (cleanup) await cleanup();
    }, hookTimeout);

    async function seed(awb: string, customerHash?: string) {
      return repo.createConversation({
        tenantKey: "tenant-1",
        tmsKeyEncrypted: "enc-test",
        awb,
        ndrId: `NDR-${awb}`,
        reasonCode: "CUSTOMER_NOT_REACHABLE",
        brand: "Plum",
        language: "en",
        customerHash: customerHash ?? `hash-${awb}`,
        openingText: "hi",
        openingLanguage: "en",
      });
    }

    it("creates and reads a conversation (tenant scoped) and exposes encrypted key only internally", async () => {
      const conv = await seed("AWB-C1");
      expect(conv.awb).toBe("AWB-C1");
      expect(conv.status).toBe("awaiting_customer");
      const got = await repo.getConversation(conv.id, "tenant-1");
      expect(got?.id).toBe(conv.id);
      expect(await repo.getConversation(conv.id, "wrong-tenant")).toBeNull();
      expect(await repo.getEncryptedTmsKey(conv.id, "tenant-1")).toBe("enc-test");
      expect(await repo.getEncryptedTmsKey(conv.id, "wrong-tenant")).toBeNull();
    });

    it("appends/lists messages and records conversation_started timeline at creation", async () => {
      const conv = await seed("AWB-C2");
      const m = await repo.appendMessage({ conversationId: conv.id, tenantKey: conv.tenantKey, role: "customer", text: "hello", language: "en" });
      expect(m.role).toBe("customer");
      const msgs = await repo.listMessages(conv.id, conv.tenantKey);
      expect(msgs.map((x) => x.role)).toEqual(["agent", "customer"]);
      const tl = await repo.listTimeline(conv.awb, conv.tenantKey);
      expect(tl[0]?.eventType).toBe("conversation_started");
      expect(tl[0]?.detail).toMatchObject({ reason_code: "CUSTOMER_NOT_REACHABLE" });
    });

    it("saves agent turn and preserves resolved/closed status", async () => {
      const conv = await seed("AWB-C3");
      await repo.markConversationResolved({ conversationId: conv.id, tenantKey: conv.tenantKey, resolvedAt: new Date().toISOString() });
      await repo.saveAgentTurn(
        {
          conversationId: conv.id, state: "opened", reasonCode: conv.reasonCode, language: "en", collected: {},
          pendingAction: null, askedFor: null, pincodeRetries: 0, redirectCount: 0, optedOut: false, handedOver: false,
          outcomeAction: null, outcomeStatus: null, writebackStatus: null, lastActionType: null, lastActionIdempotencyKey: null,
        },
        { conversationId: conv.id, model: "test-model", promptTokens: 1, completionTokens: 1, totalTokens: 2, fallbackUsed: false, handedOver: false, outcomeAction: "none" },
      );
      const after = await repo.getConversation(conv.id, conv.tenantKey);
      expect(after?.status).toBe("resolved");
      const state = await repo.getAgentState(conv.id);
      expect(state?.conversationId).toBe(conv.id);
      expect(state?.reasonCode).toBe("CUSTOMER_NOT_REACHABLE");
    });

    it("supports agent turn with no real outcome action (collecting turn uses 'none')", async () => {
      const conv = await seed("AWB-C3B");
      await repo.saveAgentTurn(
        {
          conversationId: conv.id, state: "collecting", reasonCode: conv.reasonCode, language: "en", collected: {},
          pendingAction: null, askedFor: "date", pincodeRetries: 0, redirectCount: 0, optedOut: false, handedOver: false,
          outcomeAction: null, outcomeStatus: "collecting", writebackStatus: null, lastActionType: null, lastActionIdempotencyKey: null,
        },
        { conversationId: conv.id, model: "test-model", promptTokens: 1, completionTokens: 1, totalTokens: 2, fallbackUsed: false, handedOver: false, outcomeAction: "none" },
      );
      const state = await repo.getAgentState(conv.id);
      expect(state?.state).toBe("collecting");
    });

    it("appends timeline events and lists by awb/tenant", async () => {
      const conv = await seed("AWB-C4");
      await repo.appendTimelineEvent({ tenantKey: conv.tenantKey, conversationId: conv.id, awb: conv.awb, eventType: "tms_call", detail: { path: "/reattempt" } });
      await repo.appendTimelineEvent({ tenantKey: conv.tenantKey, conversationId: conv.id, awb: conv.awb, eventType: "writeback_result", detail: { status: "succeeded" } });
      const tl = await repo.listTimeline(conv.awb, conv.tenantKey);
      expect(tl.map((t) => t.eventType)).toEqual(["conversation_started", "tms_call", "writeback_result"]);
      expect(await repo.listTimeline(conv.awb, "wrong-tenant")).toEqual([]);
    });

    it("ledger: insert-before-call, unique logical action, reset retry, update", async () => {
      const conv = await seed("AWB-C5");
      const pending = await repo.insertActionLedgerPending({
        id: "k1", tenantKey: conv.tenantKey, conversationId: conv.id, awb: conv.awb,
        actionType: "reattempt", normalizedPayload: { date: "2026-12-24", slot: "morning" }, status: "pending",
      });
      expect(pending.status).toBe("pending");
      expect(pending.id).toBe("k1");

      const dup = await repo.insertActionLedgerPending({
        id: "k2", tenantKey: conv.tenantKey, conversationId: conv.id, awb: conv.awb,
        actionType: "reattempt", normalizedPayload: { date: "2026-12-25", slot: "afternoon" }, status: "pending",
      });
      expect(dup.id).toBe("k1");

      expect((await repo.getActionLedger(conv.id, "reattempt"))?.id).toBe("k1");
      expect((await repo.getActionLedgerById("k1"))?.conversationId).toBe(conv.id);

      const failed = await repo.updateActionLedger({
        id: "k1", tenantKey: conv.tenantKey, conversationId: conv.id, awb: conv.awb,
        actionType: "reattempt", normalizedPayload: { date: "2026-12-24", slot: "morning" }, status: "failed",
        error: { code: "BAD_DATE" },
      });
      expect(failed.status).toBe("failed");

      const retried = await repo.resetActionLedgerForRetry({
        id: "k3", tenantKey: conv.tenantKey, conversationId: conv.id, awb: conv.awb,
        actionType: "reattempt", normalizedPayload: { date: "2026-12-25", slot: "afternoon" }, status: "pending",
      });
      expect(retried.id).toBe("k3");
      expect(retried.status).toBe("pending");
      expect((await repo.getActionLedger(conv.id, "reattempt"))?.id).toBe("k3");
    });

    it("marks handed_over and ops_followup statuses", async () => {
      const a = await seed("AWB-C6A");
      await repo.markConversationHandedOver({ conversationId: a.id, tenantKey: a.tenantKey, reason: "test" });
      expect((await repo.getConversation(a.id, a.tenantKey))?.status).toBe("handed_over");

      const b = await seed("AWB-C6B");
      await repo.markConversationOpsFollowup({ conversationId: b.id, tenantKey: b.tenantKey, reason: "reminder" });
      expect((await repo.getConversation(b.id, b.tenantKey))?.status).toBe("ops_followup");
      // ops_followup is not a handover; saveAgentTurn should be able to resume it.
      await repo.saveAgentTurn(
        { conversationId: b.id, state: "collecting", reasonCode: b.reasonCode, language: "en", collected: {}, pendingAction: null, askedFor: null, pincodeRetries: 0, redirectCount: 0, optedOut: false, handedOver: false },
        { conversationId: b.id, model: "m", promptTokens: 0, completionTokens: 0, totalTokens: 0, fallbackUsed: false, handedOver: false, outcomeAction: "none" },
      );
      expect((await repo.getConversation(b.id, b.tenantKey))?.status).toBe("awaiting_customer");
    });

    it("reminder claim lifecycle: schedule, not due, claim once, mark sent, cancel", async () => {
      const conv = await seed("AWB-C7");
      const past = "2026-12-23T09:00:00.000Z";
      const future = "2026-12-23T11:00:00.000Z";
      const beforeDue = "2026-12-23T10:00:00.000Z";
      const afterDue = "2026-12-23T10:01:00.000Z";

      await repo.scheduleReminder({ conversationId: conv.id, tenantKey: conv.tenantKey, awb: conv.awb, dueAt: future });

      // Not yet due: nothing claimed.
      const notDue = await repo.claimDueReminders(beforeDue, 10);
      expect(notDue.find((r) => r.conversationId === conv.id)).toBeUndefined();

      // Reschedule (customer replied) to a due time and claim exactly once.
      await repo.scheduleReminder({ conversationId: conv.id, tenantKey: conv.tenantKey, awb: conv.awb, dueAt: past });
      const claimed = await repo.claimDueReminders(afterDue, 10);
      const mine = claimed.find((r) => r.conversationId === conv.id);
      expect(mine).toBeTruthy();
      expect(mine!.status).toBe("claimed");
      expect(mine!.attempts).toBe(1);

      // Claiming must be exclusive BEFORE markReminderSent (in-flight worker protection).
      const claimedTwice = await repo.claimDueReminders(afterDue, 10);
      expect(claimedTwice.find((r) => r.conversationId === conv.id)).toBeUndefined();

      await repo.markReminderSent(mine!.id, afterDue);
      const claimedAfterSent = await repo.claimDueReminders(afterDue, 10);
      expect(claimedAfterSent.find((r) => r.conversationId === conv.id)).toBeUndefined();

      // Cancel before claim: never returned.
      const conv2 = await seed("AWB-C7B");
      await repo.scheduleReminder({ conversationId: conv2.id, tenantKey: conv2.tenantKey, awb: conv2.awb, dueAt: past });
      await repo.cancelReminder(conv2.id);
      const claimed2 = await repo.claimDueReminders(afterDue, 10);
      expect(claimed2.find((r) => r.conversationId === conv2.id)).toBeUndefined();
    });

    it("durable opt-out registry: tenant-scoped suppression, opt_out status/timeline and reminder cancellation", async () => {
      const customerHash = "hmac-customer-opt-contract";
      const a = await seed("AWB-OPT-A", customerHash);
      const b = await seed("AWB-OPT-B", customerHash);
      await repo.scheduleReminder({
        conversationId: b.id, tenantKey: b.tenantKey, awb: b.awb,
        dueAt: "2026-12-23T09:00:00.000Z",
      });

      expect(await repo.isOptedOut("tenant-1", customerHash)).toBe(false);
      const reg = await repo.registerOptOut({
        tenantKey: "tenant-1", customerHash, awb: a.awb,
        sourceConversationId: a.id, source: "stop",
      });
      expect(reg).toMatchObject({ tenantKey: "tenant-1", customerHash, awb: a.awb, sourceConversationId: a.id, source: "stop" });
      expect(await repo.isOptedOut("tenant-1", customerHash)).toBe(true);
      expect(await repo.isOptedOut("other-tenant", customerHash)).toBe(false);
      // Idempotent by (tenant_key, customer_hash).
      const again = await repo.registerOptOut({ tenantKey: "tenant-1", customerHash, awb: "AWB-OTHER", source: "stop" });
      expect(again.awb).toBe(a.awb);

      await repo.markConversationOptedOut({
        conversationId: a.id, tenantKey: a.tenantKey, at: "2026-12-23T10:00:00.000Z", source: "stop",
      });
      expect((await repo.getConversation(a.id, a.tenantKey))?.status).toBe("opted_out");
      expect((await repo.getAgentState(a.id))?.optedOut).toBe(true);
      expect((await repo.listTimeline(a.awb, a.tenantKey)).some((t) => t.eventType === "opt_out")).toBe(true);

      // Reminder for another conversation of the same opted-out customer is skipped and cancelled.
      const due = await repo.claimDueReminders("2026-12-23T11:00:00.000Z", 10);
      expect(due.find((r) => r.conversationId === b.id)).toBeUndefined();
    });

    it("new conversation for an opted-out customer has no opening message and is marked opted_out", async () => {
      const customerHash = "hmac-customer-opt-contract-new";
      await repo.registerOptOut({ tenantKey: "tenant-1", customerHash, source: "stop" });
      expect(await repo.isOptedOut("tenant-1", customerHash)).toBe(true);
      // New conversation for the opted-out customer: created without an opening message.
      const c = await repo.createConversation({
        tenantKey: "tenant-1",
        tmsKeyEncrypted: "enc-test",
        awb: "AWB-OPT-C",
        reasonCode: "CUSTOMER_NOT_REACHABLE",
        brand: "Plum",
        language: "en",
        customerHash,
        openingText: "",
      });
      await repo.markConversationOptedOut({
        conversationId: c.id, tenantKey: c.tenantKey, at: "2026-12-23T10:30:00.000Z", source: "registry",
      });
      expect((await repo.getConversation(c.id, c.tenantKey))?.status).toBe("opted_out");
      expect((await repo.listMessages(c.id, c.tenantKey)).filter((m) => m.role === "agent")).toHaveLength(0);
    });


    it("lists conversations with filters and returns last message", async () => {
      const a = await seed("AWB-L1");
      const b = await repo.createConversation({ tenantKey: "tenant-1", tmsKeyEncrypted: "enc", awb: "AWB-L2", reasonCode: "ADDRESS_ISSUE", brand: "Boat", language: "hi", customerHash: "h2", openingText: "hi" });
      await repo.appendMessage({ conversationId: a.id, tenantKey: a.tenantKey, role: "customer", text: "hello", language: "en" });
      await repo.markConversationResolved({ conversationId: b.id, tenantKey: b.tenantKey, resolvedAt: "2026-12-23T10:00:00.000Z" });
      const all = await repo.listConversations({});
      expect(all.length).toBeGreaterThanOrEqual(2);
      const resolved = await repo.listConversations({ status: "resolved" });
      expect(resolved.some((c) => c.id === b.id)).toBe(true);
      expect(resolved.every((c) => c.status === "resolved")).toBe(true);
      const byReason = await repo.listConversations({ reasonCode: "ADDRESS_ISSUE" });
      expect(byReason.some((c) => c.id === b.id)).toBe(true);
      expect(byReason.every((c) => c.reasonCode === "ADDRESS_ISSUE")).toBe(true);
      const byBrand = await repo.listConversations({ brand: "Boat" });
      expect(byBrand.some((c) => c.id === b.id)).toBe(true);
      const aRow = all.find((c) => c.id === a.id);
      expect(aRow?.lastMessageText).toBe("hello");
    });

    it("listConversations: every filter combination, date range, empty result, limit and injection-safe values", async () => {
      const beforeFixture = await repo.listConversations({ limit: 500 });
      const tag = `LC-${Date.now()}`;
      const brandA = `BrandA-${tag}`;
      const brandB = `BrandB-${tag}`;
      const reasonA = `REASON_A_${tag}`;
      const reasonB = `REASON_B_${tag}`;
      const base = {
        tenantKey: "tenant-1",
        tmsKeyEncrypted: "enc-test",
        ndrId: null,
        customerHash: null,
        openingText: "hi",
        openingLanguage: "en",
      };
      const c1 = await repo.createConversation({ ...base, awb: `AWB-${tag}-1`, brand: brandA, reasonCode: reasonA, language: "fr" });
      const c2 = await repo.createConversation({ ...base, awb: `AWB-${tag}-2`, brand: brandA, reasonCode: reasonA, language: "en" });
      const c3 = await repo.createConversation({ ...base, awb: `AWB-${tag}-3`, brand: brandA, reasonCode: reasonB, language: "fr" });
      const c4 = await repo.createConversation({ ...base, awb: `AWB-${tag}-4`, brand: brandB, reasonCode: reasonA, language: "hi" });
      await repo.appendMessage({ conversationId: c1.id, tenantKey: c1.tenantKey, role: "customer", text: "hello filter", language: "fr" });
      await repo.markConversationResolved({ conversationId: c2.id, tenantKey: c2.tenantKey, resolvedAt: new Date().toISOString() });
      await repo.markConversationHandedOver({ conversationId: c3.id, tenantKey: c3.tenantKey, reason: "test" });

      // Refresh from repo so fixture reflects post-mutation DB state (PgRepo returns fresh rows;
      // InMemoryRepo mutates in place, so this keeps the test correct for both).
      const fixture = [
        (await repo.getConversation(c1.id, c1.tenantKey))!,
        (await repo.getConversation(c2.id, c2.tenantKey))!,
        (await repo.getConversation(c3.id, c3.tenantKey))!,
        (await repo.getConversation(c4.id, c4.tenantKey))!,
      ];
      const earliest = fixture.reduce((min, c) => (c.createdAt < min ? c.createdAt : min), fixture[0]!.createdAt);
      const dateFrom = new Date(Date.parse(earliest) - 60_000).toISOString();
      const dateTo = new Date(Date.now() + 60_000).toISOString();

      // Documented order (must match both repos): most recent activity first =
      // lastMessageAt desc (nulls last), then createdAt desc, then id desc.
      function cmpListOrder(a: { lastMessageAt?: string | null; createdAt: string; id: string }, b: { lastMessageAt?: string | null; createdAt: string; id: string }): number {
        const am = a.lastMessageAt ?? null;
        const bm = b.lastMessageAt ?? null;
        if (am !== bm) {
          if (am === null) return 1; // nulls last
          if (bm === null) return -1;
          if (am !== bm) return bm.localeCompare(am);
        }
        if (a.createdAt !== b.createdAt) return b.createdAt.localeCompare(a.createdAt);
        return b.id.localeCompare(a.id);
      }

      function matchesFilters(c: any, filters: any): boolean {
        if (filters.status === "active") {
          if (["resolved", "closed", "opted_out", "handed_over", "ops_followup"].includes(c.status)) return false;
        } else if (filters.status && c.status !== filters.status) return false;
        if (filters.reasonCode && c.reasonCode !== filters.reasonCode) return false;
        if (filters.language && c.language !== filters.language) return false;
        if (filters.brand && c.brand !== filters.brand) return false;
        if (filters.dateFrom && c.createdAt < filters.dateFrom) return false;
        if (filters.dateTo && c.createdAt > filters.dateTo) return false;
        return true;
      }

      const combos: any[] = [];
      for (const status of [undefined, "active", "awaiting_customer", "resolved", "handed_over"]) {
        for (const reasonCode of [undefined, reasonA, reasonB]) {
          for (const language of [undefined, "fr", "en", "hi"]) {
            for (const brand of [undefined, brandA, brandB]) {
              // {} (no filter) is checked separately; expected() only knows this fixture.
              if (status || reasonCode || language || brand) {
                combos.push({ status, reasonCode, language, brand });
              }
            }
          }
        }
      }
      combos.push(
        { dateFrom },
        { dateTo },
        { dateFrom, dateTo },
        { dateFrom, dateTo, status: "awaiting_customer", reasonCode: reasonA, language: "fr", brand: brandA, limit: 10 },
        { dateFrom, dateTo, limit: 1 },
        { dateFrom, dateTo, limit: 2 },
        { dateFrom: dateTo, dateTo: dateFrom }, // empty date range
        { brand: `NO_SUCH_BRAND_${tag}` }, // empty result
        { status: "' OR 1=1 --" }, // unknown status / injection attempt
        { brand: "'; DROP TABLE conversations; --" },
        { reasonCode: "x' OR '1'='1" },
      );

      for (const filters of combos) {
        const rows = await repo.listConversations(filters);
        const ids = rows.map((r) => r.id);
        // Correct membership/filtering (ignore rows outside this fixture).
        const fixtureIds = new Set(fixture.map((c) => c.id));
        const expectedIds = fixture.filter((c) => matchesFilters(c, filters)).map((c) => c.id);
        const returnedFixtureIds = ids.filter((id) => fixtureIds.has(id));
        // Every returned fixture row must match the filter.
        for (const id of returnedFixtureIds) {
          expect(expectedIds, JSON.stringify(filters)).toContain(id);
        }
        // Limit respected.
        const limit = Math.max(0, Math.min(Math.floor(Number(filters.limit ?? 200)), 500));
        expect(rows.length).toBeLessThanOrEqual(limit);
        // If not truncated, all matching fixture rows must be present.
        if (rows.length < limit) {
          expect(returnedFixtureIds.sort(), JSON.stringify(filters)).toEqual(expectedIds.sort());
        }
        // Documented ordering is applied identically.
        for (let i = 1; i < rows.length; i++) {
          expect(cmpListOrder(rows[i - 1]!, rows[i]!) <= 0, `order violation at ${i} for ${JSON.stringify(filters)}`).toBe(true);
        }
      }

      const all = await repo.listConversations({ limit: 500 });
      expect(all.find((r) => r.id === c1.id)?.lastMessageText).toBe("hello filter");
      expect(all.find((r) => r.id === c1.id)?.lastMessageAt).toBeTruthy();
      expect(all.every((r) => ["open", "awaiting_customer", "handed_over", "closed", "resolved", "ops_followup", "opted_out"].includes(r.status))).toBe(true);
    }, 60_000);

    it("listConversations ordering: lastMessageAt desc (nulls last), then createdAt desc, then id desc (tie case)", async () => {
      const base = { tenantKey: "tenant-1", tmsKeyEncrypted: "enc", reasonCode: "CUSTOMER_NOT_REACHABLE", language: "en", openingText: "", openingLanguage: "en" as const };
      // Two conversations with no messages => lastMessageAt tie (both null). createdAt differs by insertion order.
      const a = await repo.createConversation({ ...base, awb: "AWB-ORD-TIE-A", brand: "TieBrand" });
      const b = await repo.createConversation({ ...base, awb: "AWB-ORD-TIE-B", brand: "TieBrand" });
      // Add a message only to the older one so it becomes most-recent-activity.
      await repo.appendMessage({ conversationId: a.id, tenantKey: a.tenantKey, role: "customer", text: "later activity", language: "en" });

      const rows = await repo.listConversations({ brand: "TieBrand", limit: 10 });
      expect(rows.map((r) => r.id)).toContain(a.id);
      expect(rows.map((r) => r.id)).toContain(b.id);
      // a has a message (non-null lastMessageAt) so it must come before b (null lastMessageAt).
      expect(rows.findIndex((r) => r.id === a.id)).toBeLessThan(rows.findIndex((r) => r.id === b.id));

      // Tie on lastMessageAt (both null): create two more with no messages.
      const c = await repo.createConversation({ ...base, awb: "AWB-ORD-TIE-C", brand: "TieBrand2" });
      const d = await repo.createConversation({ ...base, awb: "AWB-ORD-TIE-D", brand: "TieBrand2" });
      const tieRows = await repo.listConversations({ brand: "TieBrand2", limit: 10 });
      expect(tieRows).toHaveLength(2);
      // Both lastMessageAt null => order by createdAt desc, then id desc.
      for (let i = 1; i < tieRows.length; i++) {
        const prev = tieRows[i - 1]!;
        const cur = tieRows[i]!;
        const prevKey = [prev.lastMessageAt ?? "", prev.createdAt, prev.id].join("|");
        const curKey = [cur.lastMessageAt ?? "", cur.createdAt, cur.id].join("|");
        // prev must be >= cur in our desc ordering
        const am = prev.lastMessageAt ?? null;
        const bm = cur.lastMessageAt ?? null;
        if (am !== bm) {
          if (am === null) expect(bm).toBeNull(); // shouldn't happen
          else if (bm !== null) expect(am >= bm).toBe(true);
        } else if (prev.createdAt !== cur.createdAt) {
          expect(prev.createdAt >= cur.createdAt).toBe(true);
        } else {
          expect(prev.id >= cur.id).toBe(true);
        }
        expect(prevKey >= curKey || am === null || bm === null).toBe(true);
      }
      // Ensure the two are the expected ones and ordering is deterministic (createdAt desc then id desc)
      const ids = tieRows.map((r) => r.id);
      expect(new Set(ids)).toEqual(new Set([c.id, d.id]));
      const expectedOrder = [c, d].sort((x, y) => {
        if (x.createdAt !== y.createdAt) return y.createdAt.localeCompare(x.createdAt);
        return y.id.localeCompare(x.id);
      }).map((r) => r.id);
      // In practice createdAt differs; if equal, id desc decides.
      if (c.createdAt !== d.createdAt) {
        expect(ids).toEqual(expectedOrder);
      } else {
        // true tie on createdAt: id desc
        expect(ids).toEqual([c.id, d.id].sort((a, b) => b.localeCompare(a)));
      }
    });

    it("sets ops pause takeover and handback and lists ledger actions", async () => {
      const conv = await seed("AWB-OPS1");
      await repo.saveAgentTurn(
        {
          conversationId: conv.id, state: "collecting", reasonCode: conv.reasonCode, language: "en", collected: { slot: "morning" },
          pendingAction: null, askedFor: null, pincodeRetries: 0, redirectCount: 0, optedOut: false, handedOver: false,
          opsPaused: false, outcomeAction: null, outcomeStatus: "collecting", writebackStatus: null, lastActionType: null, lastActionIdempotencyKey: null,
        },
        { conversationId: conv.id, model: "test", promptTokens: 1, completionTokens: 2, totalTokens: 3, fallbackUsed: false, handedOver: false, outcomeAction: "none" },
      );
      const paused = await repo.setConversationOpsPaused({ conversationId: conv.id, tenantKey: conv.tenantKey, paused: true, at: "2026-12-24T10:00:00.000Z" });
      expect(paused?.status).toBe("handed_over");
      const st = await repo.getAgentState(conv.id);
      expect(st?.opsPaused).toBe(true);
      expect(st?.handedOver).toBe(true);

      await repo.insertActionLedgerPending({ id: "act-ops-1", tenantKey: conv.tenantKey, conversationId: conv.id, awb: conv.awb, actionType: "reattempt", normalizedPayload: { date: "2026-12-25" }, payload: { date: "2026-12-25" }, status: "pending" });
      const ledger = await repo.listActionLedger(conv.id);
      expect(ledger.length).toBe(1);
      expect(ledger[0]?.actionType).toBe("reattempt");

      const resumed = await repo.setConversationOpsPaused({ conversationId: conv.id, tenantKey: conv.tenantKey, paused: false, at: "2026-12-24T10:05:00.000Z" });
      expect(resumed?.status).toBe("awaiting_customer");
      const st2 = await repo.getAgentState(conv.id);
      expect(st2?.opsPaused).toBe(false);
    });

    it("stores nullable NDR attempted_at on conversations at creation and backfills on ingestion", async () => {
      const attemptedAt = new Date(Date.now() - 10 * 60_000).toISOString();
      const conv = await repo.createConversation({
        tenantKey: "tenant-1",
        tmsKeyEncrypted: "enc-test",
        awb: "AWB-ATT-1",
        reasonCode: "CUSTOMER_NOT_REACHABLE",
        language: "en",
        attemptedAt,
        openingText: "hi",
      });
      expect((await repo.getConversation(conv.id, "tenant-1"))?.attemptedAt).toBe(attemptedAt);

      const noAttempt = await seed("AWB-ATT-2");
      expect((await repo.getConversation(noAttempt.id, "tenant-1"))?.attemptedAt).toBeNull();

      const attemptedLater = new Date(Date.now() - 5 * 60_000).toISOString();
      await repo.ingestNdrEvent({
        tenantKey: "tenant-1",
        ndrId: "NDR-ATT-2",
        awb: noAttempt.awb,
        reasonCode: "CUSTOMER_NOT_REACHABLE",
        attemptedAt: attemptedLater,
        payload: {},
        source: "webhook",
      });
      expect((await repo.getConversation(noAttempt.id, "tenant-1"))?.attemptedAt).toBe(attemptedLater);
    });

    it("getOpsMetrics computes contact rate within 30 minutes of attempted_at and median delay", async () => {
      const attemptedAt = new Date(Date.now() - 12 * 60_000).toISOString();
      const conv = await repo.createConversation({
        tenantKey: "tenant-1",
        tmsKeyEncrypted: "enc-test",
        awb: "AWB-ATT-METRICS",
        reasonCode: "CUSTOMER_NOT_REACHABLE",
        language: "en",
        attemptedAt,
        openingText: "hi",
      });

      const list = await repo.listConversations({ limit: 500 });
      expect(list.find((c) => c.id === conv.id)?.attemptedAt).toBe(attemptedAt);
      const delays = list
        .map((c) => (c.attemptedAt ? (Date.parse(c.createdAt) - Date.parse(c.attemptedAt)) / 60000 : null))
        .filter((d): d is number => d !== null && Number.isFinite(d))
        .sort((a, b) => a - b);
      const within = delays.filter((d) => d >= 0 && d <= 30).length;
      const expectedRate = list.length > 0 ? (within / list.length) * 100 : 0;
      const expectedMedian = delays.length > 0
        ? (delays.length % 2 === 1
            ? delays[(delays.length - 1) / 2]
            : (delays[delays.length / 2 - 1] + delays[delays.length / 2]) / 2)
        : null;

      const metrics = await repo.getOpsMetrics({});
      expect(metrics.contactRateWithin30MinPct).toBeCloseTo(expectedRate, 6);
      if (expectedMedian === null) expect(metrics.medianAttemptToCreateDelayMinutes).toBeNull();
      else expect(metrics.medianAttemptToCreateDelayMinutes).toBeCloseTo(expectedMedian, 6);
    });

    it("computes ops metrics with rescued and cost fields", async () => {
      const conv = await seed("AWB-M1");
      await repo.appendMessage({ conversationId: conv.id, tenantKey: conv.tenantKey, role: "customer", text: "hi", language: "en" });
      await repo.saveAgentTurn(
        {
          conversationId: conv.id, state: "ready_to_write", reasonCode: conv.reasonCode, language: "en", collected: {},
          pendingAction: "reattempt", askedFor: null, pincodeRetries: 0, redirectCount: 0, optedOut: false, handedOver: false,
          outcomeAction: "reattempt", outcomeStatus: "ready_to_write", writebackStatus: "succeeded", lastActionType: "reattempt", lastActionIdempotencyKey: "k1",
        },
        { conversationId: conv.id, model: "test", promptTokens: 1000, completionTokens: 500, totalTokens: 1500, fallbackUsed: false, handedOver: false, outcomeAction: "reattempt" },
      );
      await repo.insertActionLedgerPending({ id: "act-m1", tenantKey: conv.tenantKey, conversationId: conv.id, awb: conv.awb, actionType: "reattempt", normalizedPayload: {}, payload: {}, status: "succeeded" });
      await repo.markConversationResolved({ conversationId: conv.id, tenantKey: conv.tenantKey, resolvedAt: new Date(Date.now() + 5 * 60000).toISOString() });
      const metrics = await repo.getOpsMetrics({ priceInputPerM: 10, priceOutputPerM: 20 });
      expect(metrics.contacted).toBeGreaterThanOrEqual(1);
      expect(metrics.resolved).toBeGreaterThanOrEqual(1);
      expect(metrics.rescuedCount).toBeGreaterThanOrEqual(1);
      expect(metrics.tokenUsage.totalTokens).toBeGreaterThanOrEqual(1500);
      expect(typeof metrics.totalCostInr).toBe('number');
      expect(typeof metrics.costPerRescuedShipmentInr).toBe('number');
    });
    it("ingests NDR events idempotently by tenant+ndr id and records timeline", async () => {
      const first = await repo.ingestNdrEvent({ tenantKey: "tenant-1", ndrId: "NDR-1", awb: "AWB-C8", brand: "Plum", reasonCode: "COD_NOT_READY", payload: { ndr_id: "NDR-1" }, source: "webhook" });
      expect(first.inserted).toBe(true);
      const dup = await repo.ingestNdrEvent({ tenantKey: "tenant-1", ndrId: "NDR-1", awb: "AWB-C8", brand: "Plum", reasonCode: "COD_NOT_READY", payload: { ndr_id: "NDR-1" }, source: "poll" });
      expect(dup.inserted).toBe(false);
      const tl = await repo.listTimeline("AWB-C8", "tenant-1");
      const ndrEvents = tl.filter((t) => t.eventType === "ndr_received");
      expect(ndrEvents).toHaveLength(1);
      expect(ndrEvents[0]?.detail).toMatchObject({ ndr_id: "NDR-1", source: "webhook" });
    });
  });
}

defineRepoContract("InMemoryRepo contract", async () => ({
  repo: new InMemoryRepo(),
  cleanup: async () => {},
}));

if (TEST_DATABASE_URL) {
  defineRepoContract(
    "PgRepo contract (real Postgres)",
    async () => {
      const schema = `test_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
      await runMigrations(TEST_DATABASE_URL!, migrationsDir, { schema });
      const repo = new PgRepo({ connectionString: TEST_DATABASE_URL!, schema });
      return {
        repo,
        cleanup: async () => {
          try {
            await repo.pool.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
          } finally {
            await repo.close();
          }
        },
      };
    },
    60_000,
  );
} else {
  describe.skip("PgRepo contract (real Postgres)", () => {
    it("requires TEST_DATABASE_URL", () => {});
  });
}
