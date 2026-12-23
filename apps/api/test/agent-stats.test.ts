import { Keypair } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call, type Harness, setup, signIn, taskBody } from "./helpers.ts";

let h: Harness;
let agentId: string;

beforeAll(async () => {
  h = await setup();
  const operator = await signIn(h);
  const reg = await call(h, "POST", "/agents", operator, {
    name: "Stats Agent",
    description: "seeded",
    payoutAddress: Keypair.random().publicKey(),
    capabilities: [{ taskType: "csv-aggregate" }],
  });
  expect(reg.status).toBe(201);
  agentId = reg.body.agent.id;
  const client = await signIn(h);
  const seed = async (status: string, amount: string) => {
    const res = await call(
      h,
      "POST",
      "/tasks",
      client,
      taskBody({ title: `Stats ${status} ${amount}` }),
    );
    await h.db.query("update tasks set status=$2, amount=$3, assigned_agent_id=$4 where id=$1", [
      res.body.id,
      status,
      amount,
      agentId,
    ]);
    return res.body.id as string;
  };
  await seed("paid", "100000000"); // 10 XLM completed
  await seed("paid", "50000000"); // 5 XLM completed
  const disputedWin = await seed("resolved", "200000000"); // 20 XLM, 70% = 14
  const disputedLoss = await seed("resolved", "100000000"); // 10 XLM, 20% = 2
  await seed("open", "10000000");
  for (const [task, bps] of [
    [disputedWin, 7000],
    [disputedLoss, 2000],
  ] as const) {
    await h.db.query(
      "insert into disputes (task_id, opened_by_type, status, payee_bps) values ($1,'chain','resolved',$2)",
      [task, bps],
    );
    await h.db.query(
      `insert into arbiter_decisions (chain_event_id, task_id, arbiter_address, payee_bps, ledger, tx_hash)
       values ($1,$2,$3,$4,1,'tx')`,
      [`evt-${task}`, task, h.arbiter.publicKey(), bps],
    );
  }
  // One rejected submission on the open task.
  const { rows } = await h.db.query<{ id: string }>(
    "select id from tasks where assigned_agent_id=$1 and status='open'",
    [agentId],
  );
  await h.db.query(
    `insert into submissions (task_id, agent_id, attempt, idempotency_key, output, evidence,
       output_sha256, digest, verification, status)
     values ($1,$2,1,'k1','{}','{}','x',$3,'{}','rejected')`,
    [rows[0]?.id, agentId, "a".repeat(64)],
  );
});
afterAll(() => h.close());

describe("agent stats (#89)", () => {
  it("derives counts and earnings from seeded data", async () => {
    const res = await call(h, "GET", `/agents/${agentId}/stats`);
    expect(res.status).toBe(200);
    expect(res.body.agent.name).toBe("Stats Agent");
    expect(res.body.stats).toMatchObject({
      tasksCompleted: 2,
      tasksRejected: 1,
      tasksDisputed: 2,
      disputesWon: 1,
      disputesLost: 1,
    });
    // 10 + 5 paid + 14 + 2 dispute shares = 31 XLM
    expect(res.body.stats.earnings).toEqual([
      { asset: "XLM", amount: "31", baseUnits: "310000000" },
    ]);
    expect(res.body.recentTasks).toHaveLength(5);
  });
  it("404s for an unknown agent and is in OpenAPI", async () => {
    expect((await call(h, "GET", `/agents/${crypto.randomUUID()}/stats`)).status).toBe(404);
    const doc = await call(h, "GET", "/openapi.json");
    expect(doc.body.paths["/agents/{id}/stats"].get).toBeTruthy();
  });
});
