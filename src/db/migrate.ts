import "dotenv/config";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import pg from "pg";
import { loadEnv } from "../env.js";

const { Client } = pg;

type Direction = "up" | "down";

function stripBom(s: string): string {
  return s.replace(/^\uFEFF/, "");
}

function formatPgError(err: unknown, file: string, sql: string): string {
  const e = err as { message?: string; position?: string | number; detail?: string; hint?: string; where?: string };
  const message = e?.message ?? String(err);
  const posRaw = e?.position;
  const pos = posRaw === undefined || posRaw === null || posRaw === "" ? undefined : Number(posRaw);
  let snippet = "";
  if (pos !== undefined && Number.isFinite(pos) && pos > 0) {
    // Postgres position is 1-based.
    const idx = Math.max(0, pos - 1);
    const start = Math.max(0, idx - 80);
    const end = Math.min(sql.length, idx + 120);
    const caret = " ".repeat(idx - start) + "^";
    snippet = `\n--- failing SQL context (pos ${pos}, file ${file}) ---\n${sql.slice(start, end)}\n${caret}\n--- end context ---`;
  } else {
    // No position: show the full migration SQL (not secret) to aid debugging.
    const preview = sql.length > 800 ? sql.slice(0, 800) + "\n...[truncated]..." : sql;
    snippet = `\n--- failing migration SQL (file ${file}) ---\n${preview}\n--- end SQL ---`;
  }
  const parts = [`Migration failed in ${file}: ${message}`];
  if (pos !== undefined && Number.isFinite(pos)) parts.push(`position=${pos}`);
  if (e?.detail) parts.push(`detail=${e.detail}`);
  if (e?.hint) parts.push(`hint=${e.hint}`);
  if (e?.where) parts.push(`where=${e.where}`);
  return parts.join(" | ") + snippet;
}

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
    const raw = await fs.readFile(path.join(migrationsDir, file), "utf8");
    const sql = stripBom(raw).trim();
    if (!sql) {
      console.log(`Skipping empty migration: ${file}`);
      continue;
    }
    console.log(`Applying migration: ${file}`);
    // Whole migration file runs as a single query call inside a single transaction,
    // so a failure leaves nothing half-applied.
    await client.query("BEGIN");
    try {
      await client.query(sql);
      await client.query("INSERT INTO schema_migrations (id) VALUES ($1)", [file]);
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK");
      throw new Error(formatPgError(err, file, sql));
    }
  }
  console.log("Migrations complete.");
}

async function migrateDown(): Promise<void> {
  // Down migrations are intentionally not automated. Roll forward with a new migration.
  console.log("Down migrations are not supported. Create a new forward migration instead.");
}

export async function runMigrations(
  connectionString: string,
  migrationsDir: string,
  opts?: { schema?: string },
): Promise<void> {
  const schema = opts?.schema;
  if (schema && !/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(schema)) {
    throw new Error("Invalid schema name");
  }
  const client = new Client({ connectionString });
  await client.connect();
  try {
    if (schema) {
      await client.query(`CREATE SCHEMA IF NOT EXISTS "${schema}"`);
      await client.query(`SET search_path TO "${schema}", public`);
    }
    await migrateUp(client, migrationsDir);
  } finally {
    await client.end();
  }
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

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((err) => {
    // Do not print DATABASE_URL or other secrets. SQL text is not secret.
    const message = err instanceof Error ? err.message : String(err);
    console.error(message);
    process.exit(1);
  });
}
