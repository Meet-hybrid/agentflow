import { platformMetricsSchema } from "@agentflow/shared";
import { Keypair } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { recordWorkerIteration } from "../src/worker.ts";
import { call, type Harness, setup, signIn, taskBody, type Who } from "./helpers.ts";

const ADMIN_KEY = "test-admin-key-0123456789";

let h: Harness;
let agentKey: string;

async function seedTask(
  client: Who,
  status: string,
  taskType: string,
  agentId: string | null = null,
) {
  const res = await call(
    h,
    "POST",
    "/tasks",
    client,
    taskBody({ title: `Metric ${status} ${crypto.randomUUID().slice(0, 8)}` }),
  );
  expect(res.status).toBe(201);
  await h.db.query(
    "update tasks set status = $2, task_type = $3, assigned_agent_id = $4 where id = $1",
    [res.body.id, status, taskType, agentId],
  );
  return res.body.id as string;
}

beforeAll(async () => {
  h = await setup({ adminApiKey: ADMIN_KEY });
  const client = await signIn(h);

  const operator = await signIn(h);
  const register = async (name: string) => {
    const res = await call(h, "POST", "/agents", operator, {
      name,
      description: "metrics fixture",
      payoutAddress: Keypair.random().publicKey(),
      capabilities: [{ taskType: "csv-aggregate" }],
    });
    expect(res.status).toBe(201);
    return { id: res.body.agent.id as string, key: res.body.apiKey as string };
  };
  const agent1 = await register("Metrics Agent One");
  const agent2 = await register("Metrics Agent Two");
  agentKey = agent1.key;
  await h.db.query("update agents set status = 'suspended' where id = $1", [agent2.id]);

  const draft = await seedTask(client, "draft", "csv-aggregate");
  const open = await seedTask(client, "open", "csv-aggregate", agent1.id);
  const paidCsv = await seedTask(client, "paid", "csv-aggregate", agent1.id);
  const paidJs = await seedTask(client, "paid", "js-function", agent2.id);
  const disputed = await seedTask(client, "disputed", "js-function", agent1.id);
  const resolved = await seedTask(client, "resolved", "js-function", agent2.id);
  await h.db.query(
    `insert into disputes (task_id, opened_by_type, status, payee_bps)
     values ($1, 'chain', 'open', null), ($2, 'chain', 'resolved', 5000)`,
    [disputed, resolved],
  );

  const op = async (taskId: string, status: string, txHash: string, stale = false) => {
    await h.db.query(
      `insert into chain_ops
         (task_id, action, contract_fn, signer, requested_by_type, requested_by_id,
          status, tx_hash, unsigned_xdr, max_time, from_status, submitted_at)
       values ($1, 'fund', 'fund', $2, 'user', $3, $4, $5, 'xdr', now() + interval '1 hour',
         'draft', $6)`,
      [
        taskId,
        client.kp.publicKey(),
        crypto.randomUUID(),
        status,
        txHash,
        status === "prepared" ? null : stale ? new Date(Date.now() - 15 * 60_000) : new Date(),
      ],
    );
  };
  await op(draft, "prepared", "op-prepared");
  await op(open, "submitted", "op-submitted-fresh");
  await op(paidCsv, "submitted", "op-submitted-stale", true);
  await op(paidJs, "confirmed", "op-confirmed");
  await op(disputed, "failed", "op-failed");

  await h.db.query(
    "insert into indexer_state (key, cursor, ledger, updated_at) values ('escrow', 'cur-1', 123, now())",
  );
  await recordWorkerIteration(h.db);
});
afterAll(() => h.close());

describe("admin platform metrics (#169)", () => {
  it("requires an authenticated admin", async () => {
    expect((await call(h, "GET", "/admin/metrics")).status).toBe(401);
    const user = await signIn(h);
    expect((await call(h, "GET", "/admin/metrics", user)).status).toBe(403);
    expect((await call(h, "GET", "/admin/metrics", agentKey)).status).toBe(403);
    expect((await call(h, "GET", "/admin/metrics", await signIn(h, h.arbiter))).status).toBe(403);
    expect((await call(h, "GET", "/admin/metrics", "wrong-admin-key-0123456789")).status).toBe(401);
  });

  it("returns task, agent and worker counts and rates matching the schema", async () => {
    const res = await call(h, "GET", "/admin/metrics", ADMIN_KEY);
    expect(res.status).toBe(200);
    expect(() => platformMetricsSchema.parse(res.body)).not.toThrow();

    expect(res.body.tasks).toMatchObject({
      total: 6,
      active: 2,
      byStatus: {
        draft: 1,
        open: 1,
        paid: 2,
        disputed: 1,
        resolved: 1,
      },
      byType: { "csv-aggregate": 3, "js-function": 3 },
    });
    expect(res.body.tasks.completionRate).toBeCloseTo(2 / 6);
    expect(res.body.tasks.disputeRate).toBeCloseTo(2 / 6);

    expect(res.body.agents).toMatchObject({
      total: 2,
      active: 1,
      suspended: 1,
      assignedTasks: 5,
      completedTasks: 2,
    });
    expect(res.body.agents.completionRate).toBeCloseTo(2 / 5);

    expect(res.body.worker).toMatchObject({
      chainOps: {
        total: 5,
        prepared: 1,
        submitted: 2,
        confirmed: 1,
        failed: 1,
        expired: 0,
        superseded: 0,
      },
      staleSubmittedOps: 1,
      confirmationRate: 0.5,
      indexer: { cursor: "cur-1", ledger: 123 },
      healthy: false,
    });
    expect(res.body.worker.lastIterationAt).toBeTruthy();
    expect(res.body.worker.indexer.updatedAt).toBeTruthy();
  });

  it("reports a healthy worker once stale work is resolved", async () => {
    await h.db.query(
      "update chain_ops set status = 'confirmed' where tx_hash = 'op-submitted-stale'",
    );
    const res = await call(h, "GET", "/admin/metrics", ADMIN_KEY);
    expect(res.status).toBe(200);
    expect(res.body.worker.staleSubmittedOps).toBe(0);
    expect(res.body.worker.healthy).toBe(true);
  });

  it("reports an unhealthy worker when its last pass is old, even if the indexer moved", async () => {
    const old = new Date(Date.now() - 5 * 60_000);
    await recordWorkerIteration(h.db, old);
    const res = await call(h, "GET", "/admin/metrics", ADMIN_KEY);
    expect(res.body.worker.lastIterationAt).toBe(old.toISOString());
    expect(res.body.worker.healthy).toBe(false);
  });

  it("is documented in OpenAPI with a response schema", async () => {
    const doc = await call(h, "GET", "/openapi.json");
    const route = doc.body.paths["/admin/metrics"].get;
    expect(route).toBeTruthy();
    expect(route.responses["200"].content["application/json"].schema.$ref).toBe(
      "#/components/schemas/PlatformMetrics",
    );
    expect(doc.body.components.schemas.PlatformMetrics).toBeTruthy();
  });
});
