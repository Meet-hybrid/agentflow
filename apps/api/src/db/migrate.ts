import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import type { PoolClient } from "pg";
import type { Db } from "./pool.ts";

const DIR = fileURLToPath(new URL("./migrations/", import.meta.url));
const DOWN_SUFFIX = ".down.sql";
const MIGRATIONS_TABLE =
  "create table if not exists schema_migrations (name text primary key, applied_at timestamptz not null default now())";

async function upMigrations(): Promise<string[]> {
  return (await readdir(DIR)).filter((f) => f.endsWith(".sql") && !f.endsWith(DOWN_SUFFIX)).sort();
}

function downFileFor(name: string): string {
  return name.slice(0, -".sql".length) + DOWN_SUFFIX;
}

async function withMigrationLock<T>(db: Db, fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await db.connect();
  try {
    // Serialize concurrent migrators (e.g. API and worker starting together).
    await client.query("select pg_advisory_lock(4711)");
    await client.query(MIGRATIONS_TABLE);
    return await fn(client);
  } finally {
    await client.query("select pg_advisory_unlock(4711)").catch(() => {});
    client.release();
  }
}

/** Applies pending migrations in filename order, each in its own transaction. */
export async function migrate(db: Db): Promise<string[]> {
  return withMigrationLock(db, async (client) => {
    const done = new Set(
      (await client.query<{ name: string }>("select name from schema_migrations")).rows.map(
        (r) => r.name,
      ),
    );
    const applied: string[] = [];
    for (const name of await upMigrations()) {
      if (done.has(name)) continue;
      const sql = await readFile(DIR + name, "utf8");
      await client.query("begin");
      try {
        await client.query(sql);
        await client.query("insert into schema_migrations (name) values ($1)", [name]);
        await client.query("commit");
        applied.push(name);
      } catch (e) {
        await client.query("rollback");
        throw new Error(`migration ${name} failed: ${String(e)}`);
      }
    }
    return applied;
  });
}

export interface RollbackOptions {
  /** Number of applied migrations to revert. Defaults to 1. Ignored when `all` is true. */
  steps?: number;
  /** Revert every applied migration in reverse order. */
  all?: boolean;
}

/**
 * Reverts applied migrations in reverse filename order, each in its own
 * transaction, using the paired `<name>.down.sql` file.
 */
export async function rollback(db: Db, options: RollbackOptions = {}): Promise<string[]> {
  const { all = false, steps = 1 } = options;
  if (!Number.isInteger(steps) || steps < 1) {
    throw new Error("steps must be a positive integer");
  }
  return withMigrationLock(db, async (client) => {
    const applied = (
      await client.query<{ name: string }>("select name from schema_migrations order by name desc")
    ).rows;
    const targets = all ? applied : applied.slice(0, steps);
    const rolledBack: string[] = [];
    for (const { name } of targets) {
      const downName = downFileFor(name);
      let sql: string;
      try {
        sql = await readFile(DIR + downName, "utf8");
      } catch {
        throw new Error(`missing down migration for ${name}: expected ${downName}`);
      }
      await client.query("begin");
      try {
        await client.query(sql);
        await client.query("delete from schema_migrations where name = $1", [name]);
        await client.query("commit");
        rolledBack.push(name);
      } catch (e) {
        await client.query("rollback");
        throw new Error(`rollback ${name} failed: ${String(e)}`);
      }
    }
    return rolledBack;
  });
}
