import type { Keypair } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pollSubmittedOps } from "../src/worker.ts";
import { call, type Harness, setup, sign, signIn } from "./helpers.ts";

describe("rubric-review tasks", () => {
  let h: Harness;

  beforeAll(async () => {
    h = await setup();
  });

  afterAll(async () => {
    await h?.close();
  });

  async function doChainOp(
    taskId: string,
    actor: { token: string; kp: Keypair },
    action: string,
    body: object = {},
  ) {
    const prep = await call(h, "POST", `/tasks/${taskId}/chain-ops`, actor, { action, ...body });
    expect(prep.status).toBe(201);
    const sub = await call(h, "POST", `/chain-ops/${prep.body.id}/signed`, actor, {
      signedXdr: sign(prep.body.xdr, actor.kp),
    });
    expect(sub.status).toBe(200);
    await pollSubmittedOps({ db: h.db, chain: h.chain, log: h.app.log });
  }

  it("creates rubric task, hides scores until complete, computes mean, and allows claim", async () => {
    const client = await signIn(h);
    const reviewer1 = await signIn(h);
    const reviewer2 = await signIn(h);
    const operator = await signIn(h);

    const reg = await call(h, "POST", "/agents", operator, {
      name: "rubric-agent",
      description: "Writes docs",
      payoutAddress: operator.kp.publicKey(),
      capabilities: [{ taskType: "rubric-review" }],
    });
    expect(reg.status).toBe(201);
    const agentKey = reg.body.apiKey as string;

    const createRes = await call(h, "POST", "/tasks", client, {
      title: "Architecture doc review",
      description: "Write a clear design doc",
      acceptanceCriteria: "Reviewed by 2 humans",
      spec: {
        type: "rubric-review",
        version: 1,
        prompt: "Produce a system design doc",
        criteria: [
          { title: "Clarity", description: "Easy to follow", maxScore: 5 },
          { title: "Completeness", description: "Covers edge cases", maxScore: 5 },
        ],
        minReviewers: 2,
      },
      reward: { asset: "XLM", amount: "10" },
      deadline: new Date(Date.now() + 3600_000).toISOString(),
    });
    expect(createRes.status).toBe(201);
    const taskId = createRes.body.id as string;

    // Non-client cannot assign reviewers
    const forbiddenAssign = await call(h, "POST", `/tasks/${taskId}/rubric/reviewers`, reviewer1, {
      reviewerAddress: reviewer1.kp.publicKey(),
    });
    expect(forbiddenAssign.status).toBe(403);

    // Client assigns two reviewers
    expect(
      (
        await call(h, "POST", `/tasks/${taskId}/rubric/reviewers`, client, {
          reviewerAddress: reviewer1.kp.publicKey(),
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await call(h, "POST", `/tasks/${taskId}/rubric/reviewers`, client, {
          reviewerAddress: reviewer2.kp.publicKey(),
        })
      ).status,
    ).toBe(201);

    // Fund, apply, assign, start, submit
    await doChainOp(taskId, client, "fund");
    const appRes = await call(h, "POST", `/tasks/${taskId}/applications`, agentKey, {
      message: "Ready",
    });
    expect(appRes.status).toBe(201);
    await doChainOp(taskId, client, "accept_application", {
      applicationId: appRes.body.id,
    });
    await call(h, "POST", `/tasks/${taskId}/start`, agentKey, {});
    await doChainOp(taskId, operator, "submit", {
      output: { summary: "Design doc", deliverable: "Full markdown content" },
    });

    const rubricInitial = await call(h, "GET", `/tasks/${taskId}/rubric`, client);
    expect(rubricInitial.status).toBe(200);
    expect(rubricInitial.body.isComplete).toBe(false);
    expect(rubricInitial.body.overallMeanScore).toBeNull();
    const criteria = rubricInitial.body.criteria as Array<{ id: string }>;

    // Reviewer 1 submits scores -> still hidden from client until Reviewer 2 submits
    const c0 = criteria[0];
    const c1 = criteria[1];
    if (!c0 || !c1) throw new Error("expected 2 criteria");
    const score1 = await call(h, "POST", `/tasks/${taskId}/rubric/scores`, reviewer1, {
      scores: [
        { criterionId: c0.id, score: 5, comment: "Great" },
        { criterionId: c1.id, score: 4, comment: "Solid" },
      ],
    });
    expect(score1.status).toBe(201);
    expect(score1.body.meanScore).toBe(4.5);
    expect(score1.body.reviewComplete).toBe(false);

    const midSummary = await call(h, "GET", `/tasks/${taskId}/rubric`, client);
    expect(midSummary.body.isComplete).toBe(false);
    expect(midSummary.body.overallMeanScore).toBeNull();
    expect(midSummary.body.reviews[0].scores).toEqual([]);

    // Reviewer 2 submits scores -> review complete, mean exposed
    const score2 = await call(h, "POST", `/tasks/${taskId}/rubric/scores`, reviewer2, {
      scores: [
        { criterionId: c0.id, score: 3 },
        { criterionId: c1.id, score: 4 },
      ],
    });
    expect(score2.status).toBe(201);
    expect(score2.body.reviewComplete).toBe(true);
    expect(score2.body.overallMeanScore).toBe(4);

    const finalSummary = await call(h, "GET", `/tasks/${taskId}/rubric`, client);
    expect(finalSummary.body.isComplete).toBe(true);
    expect(finalSummary.body.overallMeanScore).toBe(4);
    expect(finalSummary.body.reviews[0].scores).toHaveLength(2);

    // Claim flow works after review (past review window on fake chain)
    h.chain.now += 86_400;
    await doChainOp(taskId, operator, "claim");
    const paidTask = await call(h, "GET", `/tasks/${taskId}`, client);
    expect(paidTask.body.status).toBe("paid");
  });
});
