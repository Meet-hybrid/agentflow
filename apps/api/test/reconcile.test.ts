/**
 * Reconcile command tests.
 *
 * These tests use the same in-memory FakeChain harness as the API tests.
 * They bypass the HTTP layer and call reconcile() directly so they run fast
 * and do not need a real Stellar RPC node.
 *
 * Scenarios covered:
 *   1. No drift – nothing to report when chain and DB agree.
 *   2. Missing task – a task that is on-chain but absent from the DB is flagged.
 *   3. Wrong status – a DB row whose status disagrees with the chain is flagged.
 *   4. --fix – wrong-status rows are repaired when fix=true.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { reconcile } from "../src/reconcile.ts";
import { pollSubmittedOps } from "../src/worker.ts";
import { type Harness, setup, sign, signIn, taskBody } from "./helpers.ts";

let h: Harness;

const log = { info() {}, warn() {}, error() {} };

function deps() {
  return { db: h.db, chain: h.chain, events: h.chain, log };
}

const worker = () => pollSubmittedOps({ db: h.db, chain: h.chain, log });

beforeAll(async () => {
  h = await setup();
});
afterAll(async () => {
  await h?.close();
});

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

/**
 * Creates a funded task (status = 'open') and returns its DB id & onchain_id.
 * Mirrors the pattern from api.test.ts: prepare → sign → submit → worker confirm.
 */
async function fundedTask() {
  const client = await signIn(h);
  const created = await h.app.inject({
    method: "POST",
    url: "/tasks",
    headers: { authorization: `Bearer ${client.token}` },
    payload: taskBody(),
  });
  expect(created.statusCode).toBe(201);
  const taskId = created.json<{ id: string }>().id;

  // Prepare the fund op.
  const prep = await h.app.inject({
    method: "POST",
    url: `/tasks/${taskId}/chain-ops`,
    headers: { authorization: `Bearer ${client.token}` },
    payload: { action: "fund" },
  });
  expect(prep.statusCode).toBe(201);
  const { id: opId, xdr } = prep.json<{ id: string; xdr: string }>();

  // Sign and submit.
  const signed = sign(xdr, client.kp);
  const submit = await h.app.inject({
    method: "POST",
    url: `/chain-ops/${opId}/signed`,
    headers: { authorization: `Bearer ${client.token}` },
    payload: { signedXdr: signed },
  });
  expect(submit.statusCode).toBe(200);

  // Let the worker confirm the tx so the task transitions to 'open'.
  await worker();

  // Verify the task is now open.
  const task = await h.app.inject({
    method: "GET",
    url: `/tasks/${taskId}`,
  });
  expect(task.json<{ status: string }>().status).toBe("open");

  // Look up the onchain_id.
  const { rows } = await h.db.query<{ onchain_id: string }>(
    "select onchain_id from tasks where id = $1",
    [taskId],
  );
  const onchainId = (rows[0] as { onchain_id: string }).onchain_id;

  // Register the event in FakeChain so the reconciler can find it.
  h.chain.recordEvent("fund", onchainId);

  return { taskId, onchainId };
}

// ---------------------------------------------------------------------------
// 1. No drift
// ---------------------------------------------------------------------------
describe("reconcile: no drift", () => {
  it("reports zero differences when DB and chain agree", async () => {
    const { onchainId } = await fundedTask();

    // The task was just confirmed – DB and chain agree (both say 'open').
    const result = await reconcile(deps(), { startLedger: 1 });

    expect(result.eventsScanned).toBeGreaterThanOrEqual(1);
    const diffs = result.differences.filter((d) => d.onchainId === onchainId);
    expect(diffs).toHaveLength(0);
  });
});

// ---------------------------------------------------------------------------
// 2. Missing task (on-chain but not in DB)
// ---------------------------------------------------------------------------
describe("reconcile: missing task", () => {
  it("flags a task that is on-chain but absent from the database", async () => {
    // A random onchain_id that was never inserted into the tasks table.
    const ghostId = "b".repeat(64);
    h.chain.recordEvent("fund", ghostId);

    const result = await reconcile(deps(), { startLedger: 1 });

    const diff = result.differences.find((d) => d.onchainId === ghostId);
    expect(diff).toBeDefined();
    expect(diff?.field).toBe("missing");
    expect(diff?.chainValue).toBe("present");
  });
});

// ---------------------------------------------------------------------------
// 3. Wrong status (DB says 'draft', chain says it's funded → should be 'open')
// ---------------------------------------------------------------------------
describe("reconcile: wrong status", () => {
  it("reports a status mismatch without touching the DB", async () => {
    const { taskId } = await fundedTask();

    // Force the DB back to 'draft' to simulate drift.
    await h.db.query("update tasks set status = 'draft' where id = $1", [taskId]);

    const result = await reconcile(deps(), { startLedger: 1, fix: false });

    const diff = result.differences.find((d) => d.taskId === taskId && d.field === "status");
    expect(diff).toBeDefined();
    expect(diff?.dbValue).toBe("draft");
    expect(diff?.chainValue).toBe("open");

    // DB must be unchanged (report-only mode).
    const { rows } = await h.db.query<{ status: string }>(
      "select status from tasks where id = $1",
      [taskId],
    );
    expect(rows[0]?.status).toBe("draft");
  });
});

// ---------------------------------------------------------------------------
// 4. --fix repairs the wrong status
// ---------------------------------------------------------------------------
describe("reconcile: --fix", () => {
  it("updates the database when fix=true", async () => {
    const { taskId } = await fundedTask();

    // Force drift.
    await h.db.query("update tasks set status = 'draft' where id = $1", [taskId]);

    const result = await reconcile(deps(), { startLedger: 1, fix: true });

    // A difference should have been found and fixed.
    const diff = result.differences.find((d) => d.taskId === taskId && d.field === "status");
    expect(diff).toBeDefined();
    expect(result.fixed).toBeGreaterThanOrEqual(1);

    // The DB row should now reflect the chain state.
    const { rows } = await h.db.query<{ status: string }>(
      "select status from tasks where id = $1",
      [taskId],
    );
    expect(rows[0]?.status).toBe("open");
  });

  it("is idempotent: running twice produces zero differences on the second pass", async () => {
    const { taskId } = await fundedTask();

    // Drift.
    await h.db.query("update tasks set status = 'draft' where id = $1", [taskId]);

    // First run repairs.
    await reconcile(deps(), { startLedger: 1, fix: true });

    // Second run should find nothing to fix for this task.
    const result2 = await reconcile(deps(), { startLedger: 1, fix: true });
    const diffs = result2.differences.filter((d) => d.taskId === taskId);
    expect(diffs).toHaveLength(0);
  });
});
