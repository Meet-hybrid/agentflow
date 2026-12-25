import assert from "node:assert/strict";
import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, describe, it } from "vitest";
import { sha256 } from "../src/auth.ts";
import { call, type Harness, SPEC, setup, signIn, taskBody } from "./helpers.ts";

let harness: Harness | undefined;

afterEach(async () => {
  await harness?.close();
  harness = undefined;
});

async function registerTestAgent(h: Harness, token: string, name: string) {
  const res = await call(h, "POST", "/agents", token, {
    name,
    payoutAddress: Keypair.random().publicKey(),
    description: "Test agent",
    capabilities: [{ taskType: "csv-aggregate", maxRows: 1000 }],
  });
  assert.equal(res.status, 201);
  return { agentId: res.body.agent.id as string, apiKey: res.body.apiKey as string };
}

describe("account export and deletion (#139)", () => {
  it("exports only the caller's data without signing secrets", async () => {
    harness = await setup();
    const alice = await signIn(harness);
    const bob = await signIn(harness);

    const aliceAgent = await registerTestAgent(harness, alice.token, "alice-bot");
    const bobAgent = await registerTestAgent(harness, bob.token, "bob-bot");

    const tplRes = await call(harness, "POST", "/templates", alice.token, {
      title: "Alice template",
      description: "Template desc",
      acceptanceCriteria: "Done",
      spec: SPEC,
      reward: { asset: "XLM", amount: "5" },
      deadlineLengthSeconds: 3600,
    });
    assert.equal(tplRes.status, 201);

    const aliceTask = await call(
      harness,
      "POST",
      "/tasks",
      alice.token,
      taskBody({ title: "Alice task" }),
    );
    assert.equal(aliceTask.status, 201);
    const bobTask = await call(
      harness,
      "POST",
      "/tasks",
      bob.token,
      taskBody({ title: "Bob private task" }),
    );
    assert.equal(bobTask.status, 201);

    const exportRes = await call(harness, "GET", "/me/export", alice.token);
    assert.equal(exportRes.status, 200);
    const body = exportRes.body;

    assert.equal(body.profile.stellarAddress, alice.kp.publicKey());
    assert.equal(body.agents.length, 1);
    assert.equal(body.agents[0].id, aliceAgent.agentId);
    assert.equal(body.agents[0].keys.length, 1);
    assert.equal("key_hash" in body.agents[0].keys[0], false);
    assert.equal("keyHash" in body.agents[0].keys[0], false);
    assert.equal(JSON.stringify(body).includes(aliceAgent.apiKey), false);
    assert.equal(JSON.stringify(body).includes(bobAgent.agentId), false);
    assert.equal(JSON.stringify(body).includes("Bob private task"), false);
    assert.equal(body.tasks.length, 1);
    assert.equal(body.tasks[0].id, aliceTask.body.id);
    assert.equal(body.templates.length, 1);
    assert.equal(body.templates[0].title, "Alice template");

    // Agent API key cannot call user-only export.
    const agentExport = await call(harness, "GET", "/me/export", aliceAgent.apiKey);
    assert.equal(agentExport.status, 401);
  });

  it("blocks deletion for active agents, open tasks, pending chain ops, disputes, unpaid rewards, and arbiter", async () => {
    harness = await setup();
    const { db, arbiter } = harness;
    const alice = await signIn(harness);

    // 1. Active agent blocker
    const ag = await registerTestAgent(harness, alice.token, "active-bot");
    let reqRes = await call(harness, "POST", "/me/delete-request", alice.token, {});
    assert.equal(reqRes.status, 409);
    assert.equal(
      reqRes.body.error.details.blockers.some((b: { type: string }) => b.type === "active_agent"),
      true,
    );

    // Suspend agent so we can test task/chain_op/dispute/unpaid blockers.
    await db.query("update agents set status = 'suspended' where id = $1", [ag.agentId]);

    // 2. Open task blocker
    const taskRes = await call(
      harness,
      "POST",
      "/tasks",
      alice.token,
      taskBody({ title: "Open task" }),
    );
    assert.equal(taskRes.status, 201);
    const taskId = taskRes.body.id as string;

    reqRes = await call(harness, "POST", "/me/delete-request", alice.token, {});
    assert.equal(reqRes.status, 409);
    assert.equal(
      reqRes.body.error.details.blockers.some((b: { type: string }) => b.type === "open_task"),
      true,
    );

    // 3. Unpaid reward (approved) + pending chain_op + open dispute
    await db.query("update tasks set status = 'approved' where id = $1", [taskId]);
    await db.query(
      `insert into chain_ops (task_id, action, contract_fn, signer, requested_by_type, requested_by_id, status, tx_hash, unsigned_xdr, max_time, from_status)
       values ($1, 'approve', 'approve', $2, 'user', (select client_id from tasks where id = $1), 'submitted', $3, 'xdr', now() + interval '1 hour', 'submitted')`,
      [taskId, alice.kp.publicKey(), `tx_${"a".repeat(61)}`],
    );
    await db.query(
      `insert into disputes (task_id, opened_by_type, reason, status)
       values ($1, 'user', 'test dispute', 'open')`,
      [taskId],
    );
    reqRes = await call(harness, "POST", "/me/delete-request", alice.token, {});
    assert.equal(reqRes.status, 409);
    const types = reqRes.body.error.details.blockers.map((b: { type: string }) => b.type);
    assert.equal(types.includes("unpaid_reward"), true);
    assert.equal(types.includes("pending_chain_op"), true);
    assert.equal(types.includes("open_dispute"), true);

    // 4. Admin/arbiter cannot delete through self-service
    const arbiterSess = await signIn(harness, arbiter);
    const arbReq = await call(harness, "POST", "/me/delete-request", arbiterSess.token, {});
    assert.equal(arbReq.status, 403);
  });

  it("enforces single-use expiring codes, cancels prior requests, anonymizes retained records, and revokes access", async () => {
    harness = await setup();
    const { db } = harness;
    const alice = await signIn(harness);
    const bob = await signIn(harness);

    // Create an unused agent (will be deleted) and a retained agent with a paid task.
    const unusedAgent = await registerTestAgent(harness, alice.token, "unused-bot");
    const retainedAgent = await registerTestAgent(harness, alice.token, "retained-bot");
    const taskRes = await call(
      harness,
      "POST",
      "/tasks",
      alice.token,
      taskBody({ title: "Completed task" }),
    );
    assert.equal(taskRes.status, 201);
    const taskId = taskRes.body.id as string;

    await db.query("update tasks set status = 'paid', assigned_agent_id = $2 where id = $1", [
      taskId,
      retainedAgent.agentId,
    ]);
    await db.query(
      "update agents set status = 'suspended' where operator_id = (select id from users where stellar_address = $1)",
      [alice.kp.publicKey()],
    );

    // First request is cancelled when a second request is issued.
    const first = await call(harness, "POST", "/me/delete-request", alice.token, {});
    assert.equal(first.status, 200);
    const firstCode = first.body.code as string;

    const second = await call(harness, "POST", "/me/delete-request", alice.token, {});
    assert.equal(second.status, 200);
    const secondCode = second.body.code as string;

    // Cancelled first code fails.
    const useFirst = await call(harness, "POST", "/me/delete-confirm", alice.token, {
      code: firstCode,
    });
    assert.equal(useFirst.status, 400);

    // Wrong user cannot use Alice's code.
    const bobUse = await call(harness, "POST", "/me/delete-confirm", bob.token, {
      code: secondCode,
    });
    assert.equal(bobUse.status, 400);

    // Expired code fails.
    await db.query(
      "update account_deletion_requests set expires_at = now() - interval '1 minute' where code_hash = $1",
      [sha256(secondCode)],
    );
    const expiredUse = await call(harness, "POST", "/me/delete-confirm", alice.token, {
      code: secondCode,
    });
    assert.equal(expiredUse.status, 400);

    // Issue fresh code and confirm deletion.
    const third = await call(harness, "POST", "/me/delete-request", alice.token, {});
    assert.equal(third.status, 200);
    const thirdCode = third.body.code as string;

    const confirmRes = await call(harness, "POST", "/me/delete-confirm", alice.token, {
      code: thirdCode,
    });
    assert.equal(confirmRes.status, 200);
    assert.deepEqual(confirmRes.body, { deleted: true, anonymizedRecords: true });

    // Session and agent API key stop working immediately.
    const meAfter = await call(harness, "GET", "/me", alice.token);
    assert.equal(meAfter.status, 401);

    const keyAfter = await call(harness, "GET", "/tasks", retainedAgent.apiKey);
    assert.equal(keyAfter.status, 401);

    // Unused agent was deleted; retained task & agent are anonymized.
    const unusedCheck = await db.query("select 1 from agents where id = $1", [unusedAgent.agentId]);
    assert.equal(unusedCheck.rows.length, 0);
    const retainedCheck = await db.query("select name, status from agents where id = $1", [
      retainedAgent.agentId,
    ]);
    assert.deepEqual(retainedCheck.rows, [{ name: "Deleted Agent", status: "suspended" }]);

    const taskAfter = await call(harness, "GET", `/tasks/${taskId}`);
    assert.equal(taskAfter.status, 200);
    assert.equal(taskAfter.body.client.address, "deleted-account");
  });
});
