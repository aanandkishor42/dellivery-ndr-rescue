import { PGlite } from "@electric-sql/pglite";
import path from "node:path";
import fs from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const migrationsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../migrations");

async function listMigrationFiles(): Promise<string[]> {
  const files = (await fs.readdir(migrationsDir)).filter((f) => /^\d+.*\.sql$/.test(f));
  return files.sort();
}

function stripBom(s: string): string {
  return s.replace(/^\uFEFF/, "");
}

async function ensureSchemaMigrations(db: PGlite): Promise<void> {
  await db.query(`CREATE TABLE IF NOT EXISTS schema_migrations (
    id text PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
  )`);
}

async function applyMigrations(db: PGlite, files: string[]): Promise<void> {
  await ensureSchemaMigrations(db);
  for (const file of files) {
    const raw = await fs.readFile(path.join(migrationsDir, file), "utf8");
    const sql = stripBom(raw).trim();
    if (!sql) continue;
    // Each file runs as one query (simple query protocol) inside one transaction,
    // exactly like the real runner: BEGIN; <file sql>; INSERT INTO schema_migrations; COMMIT.
    await db.transaction(async (tx) => {
      await tx.exec(sql);
      await tx.query("INSERT INTO schema_migrations (id) VALUES ($1)", [file]);
    });
  }
}

async function columnsOf(db: PGlite, table: string): Promise<string[]> {
  const res = await db.query(
    `SELECT column_name FROM information_schema.columns WHERE table_name=$1`,
    [table],
  );
  const rows = res.rows as Array<{ column_name: string }>;
  return rows.map((r) => r.column_name);
}

async function indexExists(db: PGlite, indexName: string): Promise<boolean> {
  const res = await db.query(`SELECT 1 FROM pg_indexes WHERE indexname=$1`, [indexName]);
  return (res.rowCount ?? 0) > 0;
}

describe("PGlite migration runner (in-process Postgres)", () => {
  it("applies all migration files in order (fresh path)", async () => {
    const db = new PGlite();
    try {
      const files = await listMigrationFiles();
      await applyMigrations(db, files);
      const optCols = await columnsOf(db, "opt_outs");
      expect(optCols).toContain("customer_hash");
      expect(optCols).toContain("source_conversation_id");
      expect(optCols).not.toContain("customer_phone_hash");
      expect(optCols).not.toContain("customer_phone_masked");
      expect(await indexExists(db, "uq_opt_outs_tenant_customer_hash")).toBe(true);
      expect((await columnsOf(db, "conversations"))).toContain("customer_hash");
      expect((await columnsOf(db, "conversations"))).toContain("attempted_at");
      expect((await columnsOf(db, "ndr_events"))).toContain("customer_hash");
    } finally {
      await db.close();
    }
  }, 30_000);

  it("migration 009 is idempotent and attempted_at is nullable", async () => {
    const db = new PGlite();
    try {
      const files = (await listMigrationFiles()).filter((f) => f !== "009_conversation_attempted_at.sql");
      expect(await listMigrationFiles()).toContain("009_conversation_attempted_at.sql");
      await applyMigrations(db, files);
      // Running 009's SQL twice must be a no-op (ADD COLUMN IF NOT EXISTS).
      const sql = stripBom(await fs.readFile(path.join(migrationsDir, "009_conversation_attempted_at.sql"), "utf8")).trim();
      await db.exec(sql);
      await db.exec(sql);
      const count = await db.query(
        `SELECT count(*)::int AS n FROM information_schema.columns
          WHERE table_name='conversations' AND column_name='attempted_at'`,
      );
      expect((count.rows[0] as { n: number }).n).toBe(1);
      const columns = await db.query(
        `SELECT is_nullable FROM information_schema.columns
          WHERE table_name='conversations' AND column_name='attempted_at'`,
      );
      expect((columns.rows[0] as { is_nullable: string }).is_nullable).toBe("YES");
      await db.query(`INSERT INTO conversations (id, tenant_key, awb, reason_code) VALUES ('c1','t1','A1','REASON')`);
      const row = await db.query(`SELECT attempted_at FROM conversations WHERE id='c1'`);
      expect((row.rows[0] as { attempted_at: unknown }).attempted_at).toBeNull();
    } finally {
      await db.close();
    }
  }, 30_000);

  it("upgrade path: legacy opt_outs row is copied to customer_hash and legacy columns dropped", async () => {
    const db = new PGlite();
    try {
      const allFiles = await listMigrationFiles();
      const filesUpTo006 = allFiles.filter((f) => f !== "007_opt_out_registry.sql");
      await applyMigrations(db, filesUpTo006);
      // Insert a legacy row the way 001 allows.
      await db.query(`INSERT INTO opt_outs (tenant_key, customer_phone_hash, awb, source) VALUES ('tenant-1', 'phonehash-1', 'AWB-1', 'customer_message')`);
      // Apply 007.
      await applyMigrations(db, ["007_opt_out_registry.sql"]);
      const rows = await db.query(`SELECT customer_hash FROM opt_outs`);
      const row = rows.rows[0] as { customer_hash: string } | undefined;
      expect(row?.customer_hash).toBe("phonehash-1");
      const optCols = await columnsOf(db, "opt_outs");
      expect(optCols).not.toContain("customer_phone_hash");
      expect(optCols).not.toContain("customer_phone_masked");
      expect(await indexExists(db, "uq_opt_outs_tenant_customer_hash")).toBe(true);
    } finally {
      await db.close();
    }
  }, 30_000);
});
