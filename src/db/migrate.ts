import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { Sql } from "./repo.js";

const MIGRATIONS_DIR = fileURLToPath(new URL("./migrations/", import.meta.url));
const NAME = /^\d{3}_[a-z0-9_]+\.sql$/;

/** Applies migrations that have not run yet, in name order. Returns the names applied. */
export async function migrate(sql: Sql, dir: string = MIGRATIONS_DIR): Promise<string[]> {
  await sql.exec(
    "CREATE TABLE IF NOT EXISTS schema_migrations (name text PRIMARY KEY, applied_at timestamptz NOT NULL DEFAULT now())",
  );
  const { rows } = await sql.query<{ name: string }>("SELECT name FROM schema_migrations");
  const done = new Set(rows.map((r) => r.name));

  const files = (await readdir(dir)).filter((f) => f.endsWith(".sql")).sort();
  const applied: string[] = [];
  for (const name of files) {
    if (!NAME.test(name)) throw new Error(`Migration file name must look like 001_name.sql: ${name}`);
    if (done.has(name)) continue;
    const body = await readFile(`${dir}/${name}`, "utf8");
    // One multi-statement script runs as one implicit transaction: the migration and its record
    // commit together, or neither does.
    await sql.exec(`${body}\n;INSERT INTO schema_migrations (name) VALUES ('${name}');`);
    applied.push(name);
  }
  return applied;
}
