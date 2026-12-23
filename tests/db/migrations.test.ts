import crypto from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { runMigrations } from "../../src/db/migrate.js";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const describeIf = TEST_DATABASE_URL ? describe : describe.skip;
const migrationsDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../migrations");

async function columnsOf(client: Client, schema: string, table: string): Promise<string[]> {
  const res = await client.query(
    `SELECT column_name FROM information_schema.columns WHERE table_schema=$1 AND table_name=$2`,
    [schema, table],
  );
  return res.rows.map((r: { column_name: string }) => r.column_name);
}

async function indexExists(client: Client, schema: string, indexName: string): Promise<boolean> {
  const res = await client.query(
    `SELECT 1 FROM pg_indexes WHERE schemaname=$1 AND indexname=$2`,
    [schema, indexName],
  );
  return (res.rowCount ?? 0) > 0;
}

describeIf("migration runner (real Postgres)", () => {
  const schemas: string[] = [];

  afterAll(async () => {
    if (!TEST_DATABASE_URL) return;
    const client = new Client({ connectionString: TEST_DATABASE_URL });
    await client.connect();
    for (const s of schemas) {
      try {
        await client.query(`DROP SCHEMA IF EXISTS "${s}" CASCADE`);
      } catch {
        // ignore
      }
    }
    await client.end();
  }, 60_000);

  it("fresh schema: all migrations apply; opt_outs uses customer_hash with unique index", async () => {
    const schema = `migfresh_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    schemas.push(schema);
    await runMigrations(TEST_DATABASE_URL!, migrationsDir, { schema });
    const client = new Client({ connectionString: TEST_DATABASE_URL! });
    await client.connect();
    try {
      const optCols = await columnsOf(client, schema, "opt_outs");
      expect(optCols).toContain("customer_hash");
      expect(optCols).toContain("source_conversation_id");
      expect(optCols).not.toContain("customer_phone_hash");
      expect(optCols).not.toContain("customer_phone_masked");
      expect(await indexExists(client, schema, "uq_opt_outs_tenant_customer_hash")).toBe(true);
      expect((await columnsOf(client, schema, "conversations"))).toContain("customer_hash");
      expect((await columnsOf(client, schema, "ndr_events"))).toContain("customer_hash");
    } finally {
      await client.end();
    }
  }, 60_000);

  it("upgrade path: legacy opt_outs row is copied to customer_hash and legacy columns dropped", async () => {
    const schema = `migupg_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
    schemas.push(schema);
    // Copy 001-006 to a temp dir.
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "ndr-mig-"));
    try {
      const files = (await fs.readdir(migrationsDir)).filter((f) => /^\d+.*\.sql$/.test(f) && f !== "007_opt_out_registry.sql");
      for (const f of files) {
        await fs.copyFile(path.join(migrationsDir, f), path.join(tmpDir, f));
      }
      await runMigrations(TEST_DATABASE_URL!, tmpDir, { schema });
      // Insert a legacy row the way 001 allows.
      const client = new Client({ connectionString: TEST_DATABASE_URL! });
      await client.connect();
      await client.query(`INSERT INTO "${schema}".opt_outs (tenant_key, customer_phone_hash, awb, source) VALUES ('tenant-1', 'phonehash-1', 'AWB-1', 'customer_message')`);
      await client.end();
      // Apply 007.
      await runMigrations(TEST_DATABASE_URL!, migrationsDir, { schema });
      // Assert the row was copied and legacy columns are gone.
      const client2 = new Client({ connectionString: TEST_DATABASE_URL! });
      await client2.connect();
      try {
        const rows = await client2.query(`SELECT customer_hash FROM "${schema}".opt_outs`);
        expect(rows.rows[0]?.customer_hash).toBe("phonehash-1");
        const optCols = await columnsOf(client2, schema, "opt_outs");
        expect(optCols).not.toContain("customer_phone_hash");
        expect(optCols).not.toContain("customer_phone_masked");
        expect(await indexExists(client2, schema, "uq_opt_outs_tenant_customer_hash")).toBe(true);
      } finally {
        await client2.end();
      }
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  }, 60_000);
});
