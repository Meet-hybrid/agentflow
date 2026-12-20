import { afterEach, describe, expect, it } from "vitest";
import { buildSubmission, call, chainOp, setup, signIn, taskBody } from "./helpers.ts";

const harnesses: Awaited<ReturnType<typeof setup>>[] = [];
afterEach(async () => {
  while (harnesses.length) await harnesses.pop()?.close();
});

async function makeHarness() {
  const h = await setup();
  harnesses.push(h);
  return h;
}

describe("account export and deletion", () => {
  it("exports caller data without secrets or other users' private data", async () => {
    const h = await makeHarness();
    const client = await signIn(h);
    const other = await signIn(h);

    const agentRes = await call(h, "POST", "/agents", client, {
      name: "export-agent",
      payoutAddress: other.kp.publicKey(),
      capabilities: [{ taskType: "csv-aggregate" }],
    });
    expect(agentRes.status).toBe(201);

    const taskRes = await call(h, "POST", "/tasks", client, taskBody());
    expect(taskRes.status).toBe(201);

    const otherTaskRes = await call(h, "POST", "/tasks", other, taskBody({ title: "Other user" }));
    expect(otherTaskRes.status).toBe(201);

    const tplRes = await call(h, "POST", "/templates", client, {
      title: "My template",
      description: "Template description",
      acceptanceCriteria: "Matches deterministic output",
      spec: taskBody().spec,
      reward: { asset: "XLM", amount: "10" },
      deadlineLengthSeconds: 86_400,
    });
    expect(tplRes.status).toBe(201);

    const exp = await call(h, "GET", "/account/export", client);
    expect(exp.status).toBe(200);
    expect(exp.body.profile.address).toBe(client.kp.publicKey());
    expect(exp.body.agents).toHaveLength(1);
    expect(exp.body.agents[0].name).toBe("export-agent");
    expect(exp.body.agents[0].keys).toHaveLength(1);
    expect(exp.body.agents[0].keys[0]).not.toHaveProperty("key_hash");
    expect(exp.body.agents[0].keys[0]).not.toHaveProperty("keyHash");
    expect(exp.body.tasks).toHaveLength(1);
    expect(exp.body.tasks[0].id).toBe(taskRes.body.id);
    expect(exp.body.templates).toHaveLength(1);
    expect(JSON.stringify(exp.body)).not.toContain(otherTaskRes.body.id);

    // Agent API keys cannot export user account data.
    const agentExport = await call(h, "GET", "/account/export", agentRes.body.apiKey);
    expect(agentExport.status).toBe(401);
  });

  it("blocks deletion when active agents, open tasks, pending ops, disputes, or unpaid rewards exist", async () => {
    const h = await makeHarness();
    const client = await signIn(h);
    const worker = await signIn(h);

    const agentRes = await call(h, "POST", "/agents", worker, {
      name: "blocker-agent",
      payoutAddress: worker.kp.publicKey(),
      capabilities: [{ taskType: "csv-aggregate" }],
    });
    const agentId = agentRes.body.agent.id as string;
    const apiKey = agentRes.body.apiKey as string;

    // Active agent blocks worker deletion.
    const workerBlock = await call(h, "POST", "/account/delete-request", worker);
    expect(workerBlock.status).toBe(409);
    expect(workerBlock.body.error.code).toBe("ACCOUNT_DELETE_BLOCKED");
    expect(workerBlock.body.error.details.blockers).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "active_agent", id: agentId })]),
    );

    // Create & fund task -> open_task + pending_chain_op while prepared.
    const task = await call(h, "POST", "/tasks", client, taskBody());
    const taskId = task.body.id as string;

    const prep = await call(h, "POST", `/tasks/${taskId}/chain-ops`, client, { action: "fund" });
    expect(prep.status).toBe(201);

    const pendingBlock = await call(h, "POST", "/account/delete-request", client);
    expect(pendingBlock.status).toBe(409);
    expect(pendingBlock.body.error.details.blockers).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "pending_chain_op" })]),
    );

    // Complete fund, assign, submit -> open_task + unpaid_reward.
    await chainOp(h, taskId, client, { action: "fund" });
    const appRes = await call(h, "POST", `/tasks/${taskId}/applications`, apiKey, {
      message: "I can do it",
    });
    await chainOp(h, taskId, client, {
      action: "accept_application",
      applicationId: appRes.body.id,
    });
    await call(h, "POST", `/tasks/${taskId}/start`, apiKey);
    const sub = await buildSubmission(taskBody().spec);
    const subRes = await call(h, "POST", `/tasks/${taskId}/submissions`, apiKey, sub);
    await chainOp(
      h,
      taskId,
      { token: apiKey, kp: worker.kp },
      {
        action: "submit",
        submissionId: subRes.body.id,
      },
    );

    const unpaidBlock = await call(h, "POST", "/account/delete-request", client);
    expect(unpaidBlock.status).toBe(409);
    expect(unpaidBlock.body.error.details.blockers).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "open_task", id: taskId }),
        expect.objectContaining({ type: "unpaid_reward", id: taskId }),
      ]),
    );

    // Open dispute -> open_dispute blocker.
    await chainOp(h, taskId, client, { action: "dispute", reason: "Disputing submission" });
    const disputeBlock = await call(h, "POST", "/account/delete-request", client);
    expect(disputeBlock.status).toBe(409);
    expect(disputeBlock.body.error.details.blockers).toEqual(
      expect.arrayContaining([expect.objectContaining({ type: "open_dispute" })]),
    );
  });

  it("enforces single-use expiring codes, cancels prior requests, revokes access and anonymizes retained records", async () => {
    const h = await makeHarness();
    const client = await signIn(h);
    const other = await signIn(h);

    // Create a template, unused agent (suspended), and a cancelled draft task.
    await call(h, "POST", "/templates", client, {
      title: "Temp",
      description: "Desc",
      acceptanceCriteria: "Criteria",
      spec: taskBody().spec,
      reward: { asset: "XLM", amount: "5" },
      deadlineLengthSeconds: 86_400,
    });

    const unusedAgent = await call(h, "POST", "/agents", client, {
      name: "unused-agent",
      payoutAddress: other.kp.publicKey(),
      capabilities: [{ taskType: "csv-aggregate" }],
    });
    const unusedKey = unusedAgent.body.apiKey as string;
    await h.db.query("update agents set status = 'suspended' where id = $1", [
      unusedAgent.body.agent.id,
    ]);

    const task = await call(h, "POST", "/tasks", client, taskBody({ title: "Retained task" }));
    const taskId = task.body.id as string;
    await call(h, "POST", `/tasks/${taskId}/cancel`, client);

    // First request is cancelled when a second request starts.
    const req1 = await call(h, "POST", "/account/delete-request", client);
    expect(req1.status).toBe(200);
    const req2 = await call(h, "POST", "/account/delete-request", client);
    expect(req2.status).toBe(200);
    expect(req2.body.code).not.toBe(req1.body.code);

    // Old code no longer works.
    const badOld = await call(h, "POST", "/account/delete-confirm", client, {
      code: req1.body.code,
    });
    expect(badOld.status).toBe(400);

    // Wrong user cannot confirm with client's code.
    const wrongUser = await call(h, "POST", "/account/delete-confirm", other, {
      code: req2.body.code,
    });
    expect(wrongUser.status).toBe(400);

    // Confirm with valid code.
    const ok = await call(h, "POST", "/account/delete-confirm", client, {
      code: req2.body.code,
    });
    expect(ok.status).toBe(200);
    expect(ok.body.deletedAccountMarker).toBe("deleted-account");

    // Reusing code or session fails (session is revoked).
    const reused = await call(h, "POST", "/account/delete-confirm", client, {
      code: req2.body.code,
    });
    expect(reused.status).toBe(401);

    const meAfter = await call(h, "GET", "/me", client);
    expect(meAfter.status).toBe(401);

    const keyAfter = await call(h, "GET", "/me", unusedKey);
    expect(keyAfter.status).toBe(401);

    // Retained task is still readable, with anonymized client address.
    const retainedTask = await call(h, "GET", `/tasks/${taskId}`);
    expect(retainedTask.status).toBe(200);
    expect(retainedTask.body.client.address).toBe("deleted-account");

    // Expired code fails.
    const freshUser = await signIn(h);
    const req3 = await call(h, "POST", "/account/delete-request", freshUser);
    await h.db.query(
      "update account_deletion_requests set expires_at = now() - interval '1 minute' where user_id = (select id from users where stellar_address = $1)",
      [freshUser.kp.publicKey()],
    );
    const expiredRes = await call(h, "POST", "/account/delete-confirm", freshUser, {
      code: req3.body.code,
    });
    expect(expiredRes.status).toBe(400);
  });
});
