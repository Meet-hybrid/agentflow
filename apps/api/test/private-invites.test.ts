import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { pollOp } from "../src/services/chain.ts";
import {
  buildSubmission,
  call,
  chainOp,
  type Harness,
  SPEC,
  setup,
  signIn,
  taskBody,
} from "./helpers.ts";

let h: Harness;
afterEach(async () => {
  await h?.close();
});

async function registerAgent(who: Awaited<ReturnType<typeof signIn>>, name = "agent-1") {
  const payout = Keypair.random();
  const res = await call(h, "POST", "/agents", who.token, {
    name,
    description: "test agent",
    payoutAddress: payout.publicKey(),
    capabilities: [{ taskType: "csv-aggregate", maxRows: 100 }],
  });
  expect(res.status).toBe(201);
  return { id: res.body.agent.id as string, key: res.body.apiKey as string, payout };
}

async function confirmAllOps() {
  const { rows } = await h.db.query("select * from chain_ops where status = 'submitted'");
  for (const op of rows) {
    await pollOp(h.db, h.chain, op);
  }
}

describe("private tasks and wallet-addressed invitations (#141)", () => {
  it("enforces visibility for client, invited agent, arbiter and outsiders (404)", async () => {
    h = await setup();
    const client = await signIn(h);
    const invitedOp = await signIn(h);
    const outsider = await signIn(h);
    const arbiter = await signIn(h, h.arbiter);

    const invitedAgent = await registerAgent(invitedOp, "invited");
    const otherAgent = await registerAgent(outsider, "outsider");

    const created = await call(
      h,
      "POST",
      "/tasks",
      client.token,
      taskBody({ isPrivate: true, invitedAddresses: [invitedAgent.payout.publicKey()] }),
    );
    expect(created.status).toBe(201);
    const taskId = created.body.id as string;
    expect(created.body.isPrivate).toBe(true);

    // Fund the task so it is open.
    await chainOp(h, taskId, client, { action: "fund" });
    await confirmAllOps();

    // Public list (unauthenticated or outsider) must not include private task.
    const pubList = await call(h, "GET", "/tasks?status=open&sort=newest");
    expect(pubList.status).toBe(200);
    expect(pubList.body.some((t: { id: string }) => t.id === taskId)).toBe(false);

    const outsiderList = await call(h, "GET", "/tasks?status=open", outsider.token);
    expect(outsiderList.body.some((t: { id: string }) => t.id === taskId)).toBe(false);

    // The batch sync hides it from outsiders too, and shows it to the client.
    const outsiderBatch = await call(h, "POST", "/tasks/sync", outsider.token, { ids: [taskId] });
    expect(outsiderBatch.status).toBe(200);
    expect(outsiderBatch.body.results).toEqual([{ id: taskId, task: null, error: "NOT_FOUND" }]);
    const clientBatch = await call(h, "POST", "/tasks/sync", client.token, { ids: [taskId] });
    expect(clientBatch.body.results[0].task.id).toBe(taskId);

    // Client sees it via mine=client and direct id.
    const clientList = await call(h, "GET", "/tasks?mine=client", client.token);
    expect(clientList.body.some((t: { id: string }) => t.id === taskId)).toBe(true);

    // Invited agent & operator & arbiter see it in list, detail, history, applications.
    for (const viewer of [client.token, invitedAgent.key, invitedOp.token, arbiter.token]) {
      expect((await call(h, "GET", `/tasks/${taskId}`, viewer)).status).toBe(200);
      expect((await call(h, "GET", `/tasks/${taskId}/history`, viewer)).status).toBe(200);
      expect((await call(h, "GET", `/tasks/${taskId}/applications`, viewer)).status).toBe(200);
    }

    // Outsiders get 404 on detail, history, applications, and apply.
    for (const viewer of [null, outsider.token, otherAgent.key]) {
      expect((await call(h, "GET", `/tasks/${taskId}`, viewer)).status).toBe(404);
      expect((await call(h, "GET", `/tasks/${taskId}/history`, viewer)).status).toBe(404);
    }
    expect((await call(h, "GET", `/tasks/${taskId}/applications`, outsider.token)).status).toBe(
      404,
    );
    expect(
      (await call(h, "POST", `/tasks/${taskId}/applications`, otherAgent.key, { message: "hi" }))
        .status,
    ).toBe(404);
  });

  it("supports accept, decline, revoke rules, limits, duplicates and privacy toggle", async () => {
    h = await setup();
    const client = await signIn(h);
    const op1 = await signIn(h);
    const op2 = await signIn(h);
    const a1 = await registerAgent(op1, "agent-a1");
    const a2 = await registerAgent(op2, "agent-a2");

    // Create public draft, then toggle to private before any application.
    const created = await call(h, "POST", "/tasks", client.token, taskBody({ isPrivate: false }));
    const taskId = created.body.id as string;
    const toggled = await call(h, "PATCH", `/tasks/${taskId}/privacy`, client.token, {
      isPrivate: true,
    });
    expect(toggled.status).toBe(200);
    expect(toggled.body.isPrivate).toBe(true);

    // Fund task.
    await chainOp(h, taskId, client, { action: "fund" });
    await confirmAllOps();

    // Invite a1 and a2.
    const invRes = await call(h, "POST", `/tasks/${taskId}/invitations`, client.token, {
      addresses: [a1.payout.publicKey(), a2.payout.publicKey()],
    });
    expect(invRes.status).toBe(201);
    const inv1 = invRes.body[0];
    const inv2 = invRes.body[1];

    // Duplicate invite rejected.
    expect(
      (
        await call(h, "POST", `/tasks/${taskId}/invitations`, client.token, {
          addresses: [a1.payout.publicKey()],
        })
      ).status,
    ).toBe(409);

    // Invite limit (>20) rejected.
    const extra19 = Array.from({ length: 19 }, () => Keypair.random().publicKey());
    expect(
      (
        await call(h, "POST", `/tasks/${taskId}/invitations`, client.token, {
          addresses: extra19,
        })
      ).status,
    ).toBe(409);

    // Accept invitation does NOT grant start/chain role before client accepts application.
    const acceptInv = await call(
      h,
      "POST",
      `/tasks/${taskId}/invitations/${inv1.id}/accept`,
      op1.token,
    );
    expect(acceptInv.status).toBe(200);
    expect(acceptInv.body.status).toBe("accepted");
    expect((await call(h, "POST", `/tasks/${taskId}/start`, a1.key)).status).toBe(403);

    // a2 declines invitation.
    const declineInv = await call(
      h,
      "POST",
      `/tasks/${taskId}/invitations/${inv2.id}/decline`,
      a2.key,
    );
    expect(declineInv.status).toBe(200);
    expect(declineInv.body.status).toBe("declined");

    // Revoking a2's invite before any application succeeds.
    const revoke2 = await call(
      h,
      "POST",
      `/tasks/${taskId}/invitations/${inv2.id}/revoke`,
      client.token,
    );
    expect(revoke2.status).toBe(200);
    expect(revoke2.body.status).toBe("revoked");

    // a1 applies.
    const appRes = await call(h, "POST", `/tasks/${taskId}/applications`, a1.key, {
      message: "ready",
    });
    expect(appRes.status).toBe(201);

    // Privacy toggle after application is rejected.
    expect(
      (
        await call(h, "PATCH", `/tasks/${taskId}/privacy`, client.token, {
          isPrivate: false,
        })
      ).status,
    ).toBe(409);

    // Revoking a1's invite after application fails and leaves application valid.
    expect(
      (await call(h, "POST", `/tasks/${taskId}/invitations/${inv1.id}/revoke`, client.token))
        .status,
    ).toBe(409);
    const apps = await call(h, "GET", `/tasks/${taskId}/applications`, client.token);
    expect(apps.body).toHaveLength(1);
    expect(apps.body[0].id).toBe(appRes.body.id);

    // Accept application -> submit -> approve -> paid; private task stays excluded from public stats.
    await chainOp(h, taskId, client, {
      action: "accept_application",
      applicationId: appRes.body.id,
    });
    await confirmAllOps();
    await call(h, "POST", `/tasks/${taskId}/start`, a1.key);
    const sub = await call(
      h,
      "POST",
      `/tasks/${taskId}/submissions`,
      a1.key,
      await buildSubmission(SPEC),
    );
    await chainOp(
      h,
      taskId,
      { token: a1.key, kp: a1.payout },
      {
        action: "submit",
        submissionId: sub.body.id,
      },
    );
    await confirmAllOps();
    await chainOp(h, taskId, client, { action: "approve" });
    await confirmAllOps();

    const stats = await call(h, "GET", `/agents/${a1.id}/stats`);
    expect(stats.status).toBe(200);
    expect(stats.body.stats.tasksCompleted).toBe(0);
    expect(stats.body.recentTasks).toHaveLength(0);
  });
});
