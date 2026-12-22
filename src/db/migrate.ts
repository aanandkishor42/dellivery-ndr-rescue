import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { loadEnv } from "../env.js";

const { Client } = pg;

type Direction = "up" | "down";

async function ensureMigrationsTable(client: pg.Client): Promise<void> {
  await client.query(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id text PRIMARY KEY,
      applied_at timestamptz NOT NULL DEFAULT now()
    )
  `);
}

async function getApplied(client: pg.Client): Promise<Set<string>> {
  const res = await client.query<{ id: string }>(
    "SELECT id FROM schema_migrations ORDER BY id",
  );
  return new Set(res.rows.map((r) => r.id));
}

async function migrateUp(client: pg.Client, migrationsDir: string): Promise<void> {
  await ensureMigrationsTable(client);
  const applied = await getApplied(client);
  const files = (await fs.readdir(migrationsDir))
    .filter((f) => /^\d+.*\.sql$/.test(f))
    .sort();

  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = await fs.readFile(path.join(migrationsDir, file), "utf8");
    console.log(`Applying migration: ${file}`);
    await client.query("BEGIN");
    try {
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (id) VALUES ($1)", [file]);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw err;
    }
  }
  console.log("Migrations complete.");
}

async function migrateDown(): Promise<void> {
  // Down migrations are intentionally not automated. Roll forward with a new migration.
  console.log("Down migrations are not supported. Create a new forward migration instead.");
}

async function main(): Promise<void> {
  const direction = (process.argv[2] as Direction | undefined) ?? "up";
  const env = loadEnv(process.env);

  const migrationsDir = path.resolve(
    path.dirname(fileURLToPath(import.meta.url)),
    "../../migrations",
  );

  const client = new Client({ connectionString: env.DATABASE_URL });
  await client.connect();
  try {
    if (direction === "down") {
      await migrateDown();
    } else {
      await migrateUp(client, migrationsDir);
    }
  } finally {
    await client.end();
  }
}

main().catch((err) => {
  // Do not print DATABASE_URL or other secrets.
  const message = err instanceof Error ? err.message : String(err);
  console.error(`Migration failed: ${message}`);
  process.exit(1);
});
