import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate, rollback } from "../src/db/migrate.ts";
import { createPool, type Db } from "../src/db/pool.ts";

const DB_URL =
  process.env.AGENTFLOW_TEST_DATABASE_URL ??
  "postgres://agentflow:agentflow-dev@127.0.0.1:55432/agentflow_test";
const MIGRATIONS_DIR = fileURLToPath(new URL("../src/db/migrations/", import.meta.url));

const EXPECTED_UP = [
  "001_init.sql",
  "002_hidden_tests.sql",
  "002_task_filters.sql",
  "003_arbiter_decisions.sql",
  "003_artifacts.sql",
  "004_task_templates.sql",
];

const ALL_TABLES = [
  "agent_keys",
  "agent_runs",
  "agents",
  "applications",
  "arbiter_decisions",
  "artifacts",
  "chain_events",
  "chain_ops",
  "disputes",
  "indexer_state",
  "reviews",
  "schema_migrations",
  "sessions",
  "submissions",
  "task_events",
  "task_templates",
  "tasks",
  "used_challenges",
  "users",
];

const ADDRESS = `G${"A".repeat(55)}`;
const PAYOUT = `G${"B".repeat(55)}`;

let db: Db;

beforeAll(() => {
  db = createPool(DB_URL);
});

beforeEach(async () => {
  await db.query("drop schema public cascade; create schema public;");
});

afterAll(async () => {
  await db.end();
});

async function tableNames(): Promise<string[]> {
  const res = await db.query<{ table_name: string }>(
    "select table_name from information_schema.tables where table_schema = 'public' order by table_name",
  );
  return res.rows.map((r) => r.table_name);
}

async function columnNames(table: string): Promise<string[]> {
  const res = await db.query<{ column_name: string }>(
    "select column_name from information_schema.columns where table_schema = 'public' and table_name = $1 order by column_name",
    [table],
  );
  return res.rows.map((r) => r.column_name);
}

async function indexNames(): Promise<string[]> {
  const res = await db.query<{ indexname: string }>(
    "select indexname from pg_indexes where schemaname = 'public' order by indexname",
  );
  return res.rows.map((r) => r.indexname);
}

async function appliedMigrations(): Promise<string[]> {
  const res = await db.query<{ name: string }>("select name from schema_migrations order by name");
  return res.rows.map((r) => r.name);
}

async function count(table: string): Promise<number> {
  const res = await db.query<{ n: number }>(`select count(*)::int as n from ${table}`);
  return res.rows[0]?.n ?? 0;
}

interface SeededIds {
  userId: string;
  taskId: string;
}

async function seedData(): Promise<SeededIds> {
  const user = await db.query<{ id: string }>(
    "insert into users (stellar_address) values ($1) returning id",
    [ADDRESS],
  );
  const userId = user.rows[0]?.id;
  if (!userId) throw new Error("failed to insert test user");

  const task = await db.query<{ id: string }>(
    `insert into tasks (
       onchain_id, client_id, title, description, acceptance_criteria, task_type,
       spec, spec_sha256, asset_code, asset_contract, amount, deadline,
       max_duration_seconds, status, hidden_tests
     ) values ($1, $2, 'T', 'D', 'A', 'csv-aggregate', '{}', 'sha', 'XLM', 'C',
       '10', now() + interval '1 day', 60, 'open', '[{"input":1}]')
     returning id`,
    ["a".repeat(64), userId],
  );
  const taskId = task.rows[0]?.id;
  if (!taskId) throw new Error("failed to insert test task");

  await db.query(
    `insert into agents (operator_id, name, payout_address, capabilities)
     values ($1, 'agent', $2, '[]')`,
    [userId, PAYOUT],
  );
  await db.query(
    `insert into artifacts (
       task_id, uploader_role, uploader_user_id, filename, sha256, size_bytes, content_type
     ) values ($1, 'client', $2, 'f.txt', $3, 3, 'text/plain')`,
    [taskId, userId, "b".repeat(64)],
  );
  await db.query(
    `insert into arbiter_decisions (
       chain_event_id, task_id, onchain_task_id, arbiter_address, payee_bps, ledger, tx_hash
     ) values ('evt-1', $1, $2, $3, 5000, 1, 'tx-1')`,
    [taskId, "a".repeat(64), ADDRESS],
  );
  await db.query(
    `insert into task_templates (
       owner_id, title, description, acceptance_criteria, task_type,
       spec, reward_asset, reward_amount, deadline_length_seconds
     ) values ($1, 'T', 'D', 'A', 'csv-aggregate', '{}', 'XLM', '10', 3600)`,
    [userId],
  );

  return { userId, taskId };
}

describe("database migrations", () => {
  it("applies all migrations up on a fresh database and is idempotent", async () => {
    const applied = await migrate(db);
    expect(applied).toEqual(EXPECTED_UP);
    expect(await migrate(db)).toEqual([]);
    expect(await appliedMigrations()).toEqual(EXPECTED_UP);
    expect(await tableNames()).toEqual(ALL_TABLES);
    expect(await columnNames("tasks")).toContain("hidden_tests");
    const indexes = await indexNames();
    expect(indexes).toContain("tasks_filter_idx");
    expect(indexes).toContain("tasks_type_amount_idx");
  });

  it("ships a paired down migration for every up migration", async () => {
    const files = await readdir(MIGRATIONS_DIR);
    for (const name of EXPECTED_UP) {
      expect(files).toContain(name.replace(/\.sql$/, ".down.sql"));
    }
    const upFiles = files.filter((f) => f.endsWith(".sql") && !f.endsWith(".down.sql")).sort();
    expect(upFiles).toEqual(EXPECTED_UP);
  });

  it("rolls back only the latest migration and preserves existing data", async () => {
    await migrate(db);
    await seedData();

    expect(await rollback(db)).toEqual(["004_task_templates.sql"]);
    expect(await tableNames()).not.toContain("task_templates");
    expect(await appliedMigrations()).toEqual([
      "001_init.sql",
      "002_hidden_tests.sql",
      "002_task_filters.sql",
      "003_arbiter_decisions.sql",
      "003_artifacts.sql",
    ]);
    // Data in earlier migrations is untouched by the rollback.
    expect(await count("users")).toBe(1);
    expect(await count("tasks")).toBe(1);
    expect(await count("artifacts")).toBe(1);
    expect(await count("arbiter_decisions")).toBe(1);
    const hidden = await db.query<{ hidden_tests: unknown }>(
      "select hidden_tests from tasks limit 1",
    );
    expect(hidden.rows[0]?.hidden_tests).toEqual([{ input: 1 }]);

    // Re-applying restores the schema without disturbing earlier data.
    expect(await migrate(db)).toEqual(["004_task_templates.sql"]);
    expect(await tableNames()).toContain("task_templates");
    expect(await count("task_templates")).toBe(0);
    expect(await count("users")).toBe(1);
    expect(await count("tasks")).toBe(1);
  });

  it("rolls back multiple steps in reverse order and restores intermediate schema", async () => {
    await migrate(db);
    await seedData();

    expect(await rollback(db, { steps: 3 })).toEqual([
      "004_task_templates.sql",
      "003_artifacts.sql",
      "003_arbiter_decisions.sql",
    ]);
    const tables = await tableNames();
    expect(tables).not.toContain("task_templates");
    expect(tables).not.toContain("artifacts");
    expect(tables).not.toContain("arbiter_decisions");
    expect(tables).toContain("tasks");
    expect(await count("tasks")).toBe(1);

    expect(await rollback(db, { steps: 2 })).toEqual([
      "002_task_filters.sql",
      "002_hidden_tests.sql",
    ]);
    expect(await columnNames("tasks")).not.toContain("hidden_tests");
    const indexes = await indexNames();
    expect(indexes).not.toContain("tasks_filter_idx");
    expect(indexes).not.toContain("tasks_type_amount_idx");
    expect(await count("tasks")).toBe(1);

    // Rolling back the initial schema removes every table but preserves the data
    // that still existed until the final step.
    expect(await rollback(db)).toEqual(["001_init.sql"]);
    expect(await tableNames()).toEqual(["schema_migrations"]);
    expect(await appliedMigrations()).toEqual([]);
  });

  it("rolls back all migrations, restores a fresh schema, and reapplies cleanly", async () => {
    await migrate(db);
    await seedData();

    expect(await rollback(db, { all: true })).toEqual([...EXPECTED_UP].reverse());
    expect(await tableNames()).toEqual(["schema_migrations"]);
    expect(await appliedMigrations()).toEqual([]);

    // A clean migrate on the rolled-back database recreates the full schema.
    expect(await migrate(db)).toEqual(EXPECTED_UP);
    expect(await tableNames()).toEqual(ALL_TABLES);
    expect(await count("task_templates")).toBe(0);
    expect(await count("users")).toBe(0);
  });

  it("treats rollback on an empty database as a no-op", async () => {
    expect(await rollback(db, { all: true })).toEqual([]);
    expect(await rollback(db)).toEqual([]);
    expect(await appliedMigrations()).toEqual([]);
    expect(await migrate(db)).toEqual(EXPECTED_UP);
  });
});
