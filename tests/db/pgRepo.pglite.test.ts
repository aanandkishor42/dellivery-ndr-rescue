import { PGlite } from "@electric-sql/pglite";
import path from "node:path";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PgRepo } from "../../src/db/pgRepo.js";

const migrationsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../migrations");

async function listMigrationFiles(): Promise<string[]> {
  const files = (await fs.readdir(migrationsDir)).filter((f) => /^\d+.*\.sql$/.test(f));
  return files.sort();
}
function stripBom(s: string): string {
  return s.replace(/^\uFEFF/, "");
}
async function ensureSchemaMigrations(db: PGlite): Promise<void> {
  await db.query(
    "CREATE TABLE IF NOT EXISTS schema_migrations (id text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
  );
}
async function applyMigrations(db: PGlite, files: string[]): Promise<void> {
  await ensureSchemaMigrations(db);
  for (const file of files) {
    const raw = await fs.readFile(path.join(migrationsDir, file), "utf8");
    const sql = stripBom(raw).trim();
    if (!sql) continue;
    await db.transaction(async (tx) => {
      await tx.exec(sql);
      await tx.query("INSERT INTO schema_migrations (id) VALUES ($1)", [file]);
    });
  }
}

function pglitePool(db: PGlite) {
  const q = async (sql: string, params?: unknown[]) => {
    const res = await db.query(sql, params as any);
    const rowCount = (res as any).affectedRows ?? (res as any).rowCount ?? (Array.isArray(res.rows) ? res.rows.length : 0);
    return { rows: res.rows as any[], rowCount, fields: (res as any).fields ?? [] };
  };
  const client = { query: q, release: () => {} };
  return {
    query: q,
    connect: async () => client,
    end: async () => {
      await db.close();
    },
    on: (_event: string, _cb: (...args: any[]) => void) => undefined as any,
  };
}

function cmpListOrder(a: any, b: any): number {
  const ta = a.lastMessageAt ? Date.parse(a.lastMessageAt) : null;
  const tb = b.lastMessageAt ? Date.parse(b.lastMessageAt) : null;
  if (ta === null && tb !== null) return 1;
  if (ta !== null && tb === null) return -1;
  if (ta !== null && tb !== null && ta !== tb) return tb - ta;
  const ca = Date.parse(a.createdAt);
  const cb = Date.parse(b.createdAt);
  if (ca !== cb) return cb - ca;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

describe("PgRepo on PGlite (real repo, no real Postgres)", () => {
  it("listConversations + getOpsMetrics work with filters, limit, null lastMessageAt, ties, and ms timestamps", async () => {
    const db = new PGlite();
    const pool = pglitePool(db);
    const repo = new PgRepo({ pool: pool as any });
    try {
      await applyMigrations(db, await listMigrationFiles());

      const tenant = "tenant-pglite";
      // cNullA / cNullB: null lastMessageAt, SAME created_at ms -> tie broken by id desc
      // cMsg: has a message (lastMessageAt set) and ms timestamps
      // cOther: different status/reason/lang/brand/date for filter coverage
      const cNullA = "c-null-a";
      const cNullB = "c-null-b"; // lexicographically greater than cNullA
      const cMsg = "c-msg";
      const cOther = "c-other";

      // Insert conversations with explicit ms timestamps.
      await db.query(
        `INSERT INTO conversations (id, tenant_key, awb, ndr_id, brand, reason_code, language, status, attempted_at, created_at, updated_at, resolved_at)
         VALUES ($1,$2,'AWB-A','NDR-A','Acme','CUSTOMER_NOT_AVAILABLE','en','open','2026-12-25T03:51:46.389Z','2026-12-25T03:53:45.716Z','2026-12-25T03:53:45.716Z',NULL)`,
        [cNullA, tenant],
      );
      await db.query(
        `INSERT INTO conversations (id, tenant_key, awb, ndr_id, brand, reason_code, language, status, attempted_at, created_at, updated_at, resolved_at)
         VALUES ($1,$2,'AWB-B','NDR-B','Acme','CUSTOMER_NOT_AVAILABLE','en','open','2026-12-25T03:51:46.389Z','2026-12-25T03:53:45.716Z','2026-12-25T03:53:45.716Z',NULL)`,
        [cNullB, tenant],
      );
      await db.query(
        `INSERT INTO conversations (id, tenant_key, awb, ndr_id, brand, reason_code, language, status, attempted_at, created_at, updated_at, resolved_at)
         VALUES ($1,$2,'AWB-M','NDR-M','Acme','CUSTOMER_NOT_AVAILABLE','en','resolved','2026-12-25T03:51:46.389Z','2026-12-25T03:50:00.100Z','2026-12-25T04:10:00.500Z','2026-12-25T04:10:00.500Z')`,
        [cMsg, tenant],
      );
      await db.query(
        `INSERT INTO conversations (id, tenant_key, awb, ndr_id, brand, reason_code, language, status, attempted_at, created_at, updated_at, resolved_at)
         VALUES ($1,$2,'AWB-O','NDR-O','OtherBrand','ADDRESS_ISSUE','hi','handed_over','2026-12-24T01:00:00.000Z','2026-12-24T02:00:00.250Z','2026-12-24T02:00:00.250Z',NULL)`,
        [cOther, tenant],
      );

      // Message for cMsg only (gives it a lastMessageAt with ms). cNullA/cNullB have no messages.
      await db.query(
        `INSERT INTO messages (conversation_id, role, text, language, created_at) VALUES ($1,'customer','hello','en','2026-12-25T04:00:00.123Z')`,
        [cMsg],
      );

      // Action ledger row for resolved metrics (succeeded reattempt).
      await db.query(
        `INSERT INTO actions_ledger (id, conversation_id, tenant_key, awb, action_type, payload, normalized_payload, status, created_at, updated_at)
         VALUES ($1,$2,$3,'AWB-M','reattempt','{}','{}','succeeded','2026-12-25T04:05:00.100Z','2026-12-25T04:05:00.100Z')`,
        ["a1", cMsg, tenant],
      );

      // --- listConversations: no filters (all) ---
      const all = await repo.listConversations({ limit: 50 });
      const idsAll = all.map((r: any) => r.id);
      expect(idsAll).toEqual(expect.arrayContaining([cNullA, cNullB, cMsg, cOther]));

      // Millisecond timestamps preserved (the reported regression).
      const msgRow = all.find((r: any) => r.id === cMsg)!;
      expect(msgRow.attemptedAt).toBe("2026-12-25T03:51:46.389Z");
      expect(msgRow.createdAt).toBe("2026-12-25T03:50:00.100Z");
      expect(msgRow.lastMessageAt).toBe("2026-12-25T04:00:00.123Z");

      const nullA = all.find((r: any) => r.id === cNullA)!;
      const nullB = all.find((r: any) => r.id === cNullB)!;
      expect(nullA.attemptedAt).toBe("2026-12-25T03:51:46.389Z");
      expect(nullA.createdAt).toBe("2026-12-25T03:53:45.716Z");
      expect(nullA.lastMessageAt).toBeNull();
      expect(nullB.lastMessageAt).toBeNull();

      // Documented order: lastMessageAt desc nulls last, then createdAt desc, then id desc.
      for (let i = 1; i < all.length; i++) {
        expect(cmpListOrder(all[i - 1], all[i]) <= 0, `order violation at ${i}: ${all.map((r: any) => r.id)}`).toBe(true);
      }
      // Null-lastMessageAt tie: same createdAt ms -> id desc (c-null-b before c-null-a)
      const posB = all.findIndex((r: any) => r.id === cNullB);
      const posA = all.findIndex((r: any) => r.id === cNullA);
      expect(posB).toBeGreaterThanOrEqual(0);
      expect(posA).toBeGreaterThan(posB);

      // --- limit ---
      const limited = await repo.listConversations({ limit: 2 });
      expect(limited).toHaveLength(2);
      expect(limited.map((r: any) => r.id)).toEqual(all.slice(0, 2).map((r: any) => r.id));

      // --- filters (every filter) ---
      const byStatusOpen = await repo.listConversations({ status: "open", limit: 50 });
      expect(byStatusOpen.map((r: any) => r.id).sort()).toEqual([cNullA, cNullB].sort());
      byStatusOpen.forEach((r: any) => expect(r.status).toBe("open"));

      const byStatusActive = await repo.listConversations({ status: "active", limit: 50 });
      // active excludes terminal statuses (resolved/handed_over/closed/opted_out per repo logic)
      expect(byStatusActive.every((r: any) => ["open", "awaiting_customer", "ops_followup"].includes(r.status))).toBe(true);
      expect(byStatusActive.map((r: any) => r.id)).toEqual(expect.arrayContaining([cNullA, cNullB]));
      expect(byStatusActive.map((r: any) => r.id)).not.toContain(cMsg);
      expect(byStatusActive.map((r: any) => r.id)).not.toContain(cOther);

      const byReason = await repo.listConversations({ reasonCode: "ADDRESS_ISSUE", limit: 50 });
      expect(byReason.map((r: any) => r.id)).toEqual([cOther]);

      const byLang = await repo.listConversations({ language: "hi", limit: 50 });
      expect(byLang.map((r: any) => r.id)).toEqual([cOther]);

      const byBrand = await repo.listConversations({ brand: "Acme", limit: 50 });
      expect(byBrand.map((r: any) => r.id).sort()).toEqual([cNullA, cNullB, cMsg].sort());
      expect(byBrand.map((r: any) => r.id)).not.toContain(cOther);

      const byDateFrom = await repo.listConversations({ dateFrom: "2026-12-25T00:00:00.000Z", limit: 50 });
      expect(byDateFrom.map((r: any) => r.id).sort()).toEqual([cNullA, cNullB, cMsg].sort());
      expect(byDateFrom.map((r: any) => r.id)).not.toContain(cOther);

      const byDateTo = await repo.listConversations({ dateTo: "2026-12-24T23:59:59.999Z", limit: 50 });
      expect(byDateTo.map((r: any) => r.id)).toEqual([cOther]);

      // Combined filters
      const combined = await repo.listConversations({
        status: "open",
        brand: "Acme",
        reasonCode: "CUSTOMER_NOT_AVAILABLE",
        language: "en",
        dateFrom: "2026-12-25T00:00:00.000Z",
        dateTo: "2026-12-25T23:59:59.999Z",
        limit: 50,
      });
      expect(combined.map((r: any) => r.id).sort()).toEqual([cNullA, cNullB].sort());

      // --- getOpsMetrics (real PgRepo, ms timestamps) ---
      const metrics = await repo.getOpsMetrics({});
      expect(metrics.contacted).toBe(1); // only cMsg has a customer message
      expect(metrics.resolved).toBe(1);
      expect(metrics.handedOver).toBe(1);
      expect(metrics.optOuts).toBe(0);
      expect(metrics.rescuedCount).toBe(1);
      // Attempted delays are computed from created_at - attempted_at; ms precision must be preserved.
      // cNullA/cNullB: 03:53:45.716Z - 03:51:46.389Z = 119327ms = 1.988783.. min
      // cMsg: 03:50:00.100Z - 03:51:46.389Z = -106289ms (negative; included in median as code does)
      // cOther: 02:00:00.250Z - 01:00:00.000Z = 60.004166.. min
      // sorted: [-1.7714833, 1.9887833, 1.9887833, 60.0041667] => median = 1.9887833
      expect(metrics.medianAttemptToCreateDelayMinutes).toBeCloseTo(1.9887833, 3);
      // contactRateWithin30MinPct: cNullA + cNullB within [0,30], cMsg negative, cOther > 30 => 2/4 = 50%
      expect(metrics.contactRateWithin30MinPct).toBeCloseTo(50, 5);
    } finally {
      await repo.close();
    }
  }, 30_000);

  it("active filter matches repo status (same fixture pattern as repo.contract listConversations)", async () => {
    const db = new PGlite();
    const pool = pglitePool(db);
    const repo = new PgRepo({ pool: pool as any });
    try {
      await applyMigrations(db, await listMigrationFiles());

      const base = {
        tenantKey: "tenant-1",
        tmsKeyEncrypted: "enc-test",
        ndrId: null,
        customerHash: null,
        openingText: "hi",
        openingLanguage: "en",
      };
      const c1 = await repo.createConversation({ ...base, awb: "AWB-1", brand: "BrandA", reasonCode: "REASON_A", language: "fr" });
      const c2 = await repo.createConversation({ ...base, awb: "AWB-2", brand: "BrandA", reasonCode: "REASON_A", language: "en" });
      const c3 = await repo.createConversation({ ...base, awb: "AWB-3", brand: "BrandA", reasonCode: "REASON_B", language: "fr" });
      const c4 = await repo.createConversation({ ...base, awb: "AWB-4", brand: "BrandB", reasonCode: "REASON_A", language: "hi" });
      await repo.appendMessage({ conversationId: c1.id, tenantKey: c1.tenantKey, role: "customer", text: "hello filter", language: "fr" });
      await repo.markConversationResolved({ conversationId: c2.id, tenantKey: c2.tenantKey, resolvedAt: new Date().toISOString() });
      await repo.markConversationHandedOver({ conversationId: c3.id, tenantKey: c3.tenantKey, reason: "test" });

      // Reproduce the contract-test fixture shape: refresh from repo so fixture reflects DB state.
      // (Before fix, the contract test kept stale c2/c3 objects with status 'awaiting_customer',
      // so it expected 4 active but PgRepo correctly returned 2.)
      const fixture = [
        (await repo.getConversation(c1.id, c1.tenantKey))!,
        (await repo.getConversation(c2.id, c2.tenantKey))!,
        (await repo.getConversation(c3.id, c3.tenantKey))!,
        (await repo.getConversation(c4.id, c4.tenantKey))!,
      ];
      // Prove the status mutations actually happened in DB (the stale-fixture trap).
      expect(fixture.find((c) => c.id === c1.id)?.status).toBe("awaiting_customer");
      expect(fixture.find((c) => c.id === c2.id)?.status).toBe("resolved");
      expect(fixture.find((c) => c.id === c3.id)?.status).toBe("handed_over");
      expect(fixture.find((c) => c.id === c4.id)?.status).toBe("awaiting_customer");

      const rows = await repo.listConversations({ status: "active", limit: 50 });
      const fixtureIds = new Set(fixture.map((c) => c.id));
      const returnedFixtureIds = rows.map((r: any) => r.id).filter((id: string) => fixtureIds.has(id));
      const expectedIds = fixture
        .filter((c) => !["resolved", "closed", "opted_out", "handed_over", "ops_followup"].includes(c.status))
        .map((c) => c.id);

      // Only c1,c4 are active (c2 resolved, c3 handed_over).
      expect(expectedIds.sort()).toEqual([c1.id, c4.id].sort());
      expect(returnedFixtureIds.sort()).toEqual(expectedIds.sort());
      // And the stale-fixture expectation would have been wrong (would include c2,c3) — which is
      // why the contract test failed on real Postgres but passed on InMemory (same object ref).
      const staleFixture = [c1, c2, c3, c4];
      const staleExpected = staleFixture.filter((c) => !["resolved", "closed", "opted_out", "handed_over", "ops_followup"].includes(c.status)).map((c) => c.id);
      expect(staleExpected).toHaveLength(4); // stale objects still say awaiting_customer
      expect(returnedFixtureIds).toHaveLength(2); // repo correctly returns only truly-active ones
    } finally {
      await repo.close();
    }
  }, 30_000);
});
