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

async function confirmAllOps() {
  const { rows } = await h.db.query("select * from chain_ops where status = 'submitted'");
  for (const op of rows) {
    await pollOp(h.db, h.chain, op);
  }
}

describe("submission revisions (#145)", () => {
  it("numbers revisions sequentially, keeps rejected/failed revisions, enforces role visibility and latest-only approval", async () => {
    h = await setup();
    const client = await signIn(h);
    const operator = await signIn(h);
    const outsider = await signIn(h);
    const arbiter = await signIn(h, h.arbiter);

    const payout = Keypair.random();
    const reg = await call(h, "POST", "/agents", operator.token, {
      name: "rev-agent",
      description: "test",
      payoutAddress: payout.publicKey(),
      capabilities: [{ taskType: "csv-aggregate", maxRows: 100 }],
    });
    const agentKey = reg.body.apiKey as string;

    const created = await call(h, "POST", "/tasks", client.token, taskBody());
    const taskId = created.body.id as string;
    expect(created.body.latestRevision).toBeNull();
    expect(created.body.revisionCount).toBe(0);

    await chainOp(h, taskId, client, { action: "fund" });
    await confirmAllOps();
    const appRes = await call(h, "POST", `/tasks/${taskId}/applications`, agentKey, {});
    await chainOp(h, taskId, client, {
      action: "accept_application",
      applicationId: appRes.body.id,
    });
    await confirmAllOps();
    await call(h, "POST", `/tasks/${taskId}/start`, agentKey);
    await call(h, "POST", `/tasks/${taskId}/runs`, agentKey, {
      status: "succeeded",
      message: "done",
    });

    // Revision 1 (idempotent repeat returns same revision 1).
    const idem1 = "idem-rev-1-aaaaaaaa";
    const sub1 = await call(
      h,
      "POST",
      `/tasks/${taskId}/submissions`,
      agentKey,
      await buildSubmission(SPEC, idem1),
    );
    expect(sub1.status).toBe(201);
    expect(sub1.body.revision).toBe(1);
    expect(sub1.body.run_id).toBeTruthy();

    const sub1Repeat = await call(
      h,
      "POST",
      `/tasks/${taskId}/submissions`,
      agentKey,
      await buildSubmission(SPEC, idem1),
    );
    expect(sub1Repeat.status).toBe(201);
    expect(sub1Repeat.body.id).toBe(sub1.body.id);
    expect(sub1Repeat.body.revision).toBe(1);

    await chainOp(
      h,
      taskId,
      { token: agentKey, kp: payout },
      {
        action: "submit",
        submissionId: sub1.body.id,
      },
    );
    await confirmAllOps();

    // Client rejects revision 1.
    await chainOp(h, taskId, client, { action: "reject", reason: "needs fix" });
    await confirmAllOps();

    // Revision 2: failed verification (wrong output) is stored without hiding revision 1.
    const badSub = await buildSubmission(SPEC, "idem-rev-2-bad");
    badSub.output = { columns: ["region"], rows: [["wrong"]], inputRows: 1 };
    const { hashJson } = await import("@agentflow/shared");
    badSub.evidence.outputSha256 = await hashJson(badSub.output);
    const sub2 = await call(h, "POST", `/tasks/${taskId}/submissions`, agentKey, badSub);
    expect(sub2.status).toBe(201);
    expect(sub2.body.revision).toBe(2);
    expect(sub2.body.verification.matches).toBe(false);

    // Revision 3: valid resubmission.
    const sub3 = await call(
      h,
      "POST",
      `/tasks/${taskId}/submissions`,
      agentKey,
      await buildSubmission(SPEC, "idem-rev-3-good"),
    );
    expect(sub3.status).toBe(201);
    expect(sub3.body.revision).toBe(3);

    await chainOp(
      h,
      taskId,
      { token: agentKey, kp: payout },
      {
        action: "submit",
        submissionId: sub3.body.id,
      },
    );
    await confirmAllOps();

    // Task view shows latestRevision = 3 and revisionCount = 3.
    const taskDetail = await call(h, "GET", `/tasks/${taskId}`, client.token);
    expect(taskDetail.body.latestRevision).toBe(3);
    expect(taskDetail.body.revisionCount).toBe(3);

    // List revisions newest first for client, operator, arbiter.
    for (const viewer of [client.token, operator.token, arbiter.token]) {
      const list = await call(h, "GET", `/tasks/${taskId}/submissions`, viewer);
      expect(list.status).toBe(200);
      expect(list.body.map((r: { revision: number }) => r.revision)).toEqual([3, 2, 1]);
      const single = await call(h, "GET", `/tasks/${taskId}/submissions/1`, viewer);
      expect(single.status).toBe(200);
      expect(single.body.revision).toBe(1);
    }

    // Outsiders cannot read revisions (403).
    expect((await call(h, "GET", `/tasks/${taskId}/submissions`, outsider.token)).status).toBe(403);
    expect((await call(h, "GET", `/tasks/${taskId}/submissions/1`, outsider.token)).status).toBe(
      403,
    );

    // Only latest revision can be approved or disputed.
    expect(
      (
        await call(h, "POST", `/tasks/${taskId}/chain-ops`, client.token, {
          action: "approve",
          submissionId: sub1.body.id,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await call(h, "POST", `/tasks/${taskId}/chain-ops`, client.token, {
          action: "dispute",
          reason: "bad",
          submissionId: sub1.body.id,
        })
      ).status,
    ).toBe(409);

    const approveLatest = await chainOp(h, taskId, client, {
      action: "approve",
      submissionId: sub3.body.id,
    });
    expect(approveLatest.status).toBe(200);
  });
});
