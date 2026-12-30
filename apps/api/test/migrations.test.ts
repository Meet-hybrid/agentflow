import { readdir } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { migrate, rollback } from "../src/db/migrate.ts";
import { createPool, type Db } from "../src/db/pool.ts";

const DB_URL =
  process.env.AGENTFLOW_TEST_DATABASE_URL ??
  "postgres://agentflow:agentflow-dev@127.0.0.1:55432/agentflow_test";
const MIGRATIONS_DIR = fileURLToPath(new URL("../src/db/migrations/", import.meta.url));

const EXPECTED_UP = (await readdir(MIGRATIONS_DIR))
  .filter((f) => f.endsWith(".sql") && !f.endsWith(".down.sql"))
  .sort();

const ALL_TABLES = [
  "account_deletion_requests",
  "agent_keys",
  "agent_reviews",
  "agent_runs",
  "agents",
  "applications",
  "arbiter_decisions",
  "artifacts",
  "audit_logs",
  "chain_events",
  "chain_ops",
  "dispute_cases",
  "disputes",
  "email_deliveries",
  "email_delivery_attempts",
  "hidden_test_results",
  "indexer_state",
  "notification_emails",
  "notification_preferences",
  "notifications",
  "reviews",
  "rubric_reviews",
  "schema_migrations",
  "sessions",
  "spending_caps",
  "submissions",
  "task_events",
  "task_invitations",
  "task_messages",
  "task_templates",
  "task_webhooks",
  "tasks",
  "team_members",
  "teams",
  "used_challenges",
  "users",
  "webhook_deliveries",
  "webhook_delivery_attempts",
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

async function functionNames(): Promise<string[]> {
  const res = await db.query<{ proname: string }>(
    "select proname from pg_proc where pronamespace = 'public'::regnamespace order by proname",
  );
  return res.rows.map((r) => r.proname);
}

async function schemaSnapshot(): Promise<{
  tables: string[];
  columns: string[];
  indexes: string[];
  functions: string[];
}> {
  const columns = await db.query<{ table_name: string; column_name: string }>(
    "select table_name, column_name from information_schema.columns where table_schema = 'public' order by table_name, column_name",
  );
  return {
    tables: await tableNames(),
    columns: columns.rows.map((r) => `${r.table_name}.${r.column_name}`),
    indexes: await indexNames(),
    functions: await functionNames(),
  };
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
    const before = await schemaSnapshot();
    const latest = EXPECTED_UP.at(-1);
    if (!latest) throw new Error("expected at least one migration");

    expect(await rollback(db)).toEqual([latest]);
    expect(await appliedMigrations()).toEqual(EXPECTED_UP.slice(0, -1));
    expect(await schemaSnapshot()).not.toEqual(before);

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
    expect(await migrate(db)).toEqual([latest]);
    expect(await schemaSnapshot()).toEqual(before);
    expect(await count("users")).toBe(1);
    expect(await count("tasks")).toBe(1);
  });

  it("rolls back multiple steps in reverse order and restores intermediate schema", async () => {
    await migrate(db);
    await seedData();

    const firstSteps = Math.min(3, EXPECTED_UP.length);
    const firstRolledBack = EXPECTED_UP.slice(-firstSteps).reverse();
    expect(await rollback(db, { steps: firstSteps })).toEqual(firstRolledBack);
    let remaining = EXPECTED_UP.slice(0, -firstSteps);
    expect(await appliedMigrations()).toEqual(remaining);
    expect(await count("tasks")).toBe(1);
    expect(await count("artifacts")).toBe(1);
    expect(await count("arbiter_decisions")).toBe(1);

    const secondSteps = Math.min(2, remaining.length);
    const secondRolledBack = remaining.slice(-secondSteps).reverse();
    expect(await rollback(db, { steps: secondSteps })).toEqual(secondRolledBack);
    remaining = remaining.slice(0, -secondSteps);
    expect(await appliedMigrations()).toEqual(remaining);
    expect(await count("tasks")).toBe(1);

    // Rolling back the initial schema removes every table but preserves the data
    // that still existed until the final step.
    const beforeFinal = await schemaSnapshot();
    expect(await rollback(db, { all: true })).toEqual([...remaining].reverse());
    expect(await tableNames()).toEqual(["schema_migrations"]);
    expect(await appliedMigrations()).toEqual([]);
    expect(await schemaSnapshot()).not.toEqual(beforeFinal);
  });

  it("rolls back all migrations, restores a fresh schema, and reapplies cleanly", async () => {
    await migrate(db);
    await seedData();

    expect(await rollback(db, { all: true })).toEqual([...EXPECTED_UP].reverse());
    expect(await tableNames()).toEqual(["schema_migrations"]);
    expect(await indexNames()).toEqual(["schema_migrations_pkey"]);
    expect(await functionNames()).toEqual([]);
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
