import { hashJson } from "@agentflow/shared";
import { Keypair, TransactionBuilder } from "@stellar/stellar-sdk";
import { afterEach, expect, it } from "vitest";
import { pollOp } from "../src/services/chain.ts";
import { call, chainOp, type Harness, PASS, setup, sign, signIn, taskBody } from "./helpers.ts";

let h: Harness;
afterEach(async () => {
  await h?.close();
});

async function confirm() {
  const { rows } = await h.db.query("select * from chain_ops where status = 'submitted'");
  for (const op of rows) await pollOp(h.db, h.chain, op);
}

it("limits rubric scoring to assigned reviewers and releases the mean after all reviews", async () => {
  h = await setup();
  const client = await signIn(h);
  const operator = await signIn(h);
  const first = await signIn(h);
  const second = await signIn(h);
  const payout = Keypair.random();
  const spec = {
    type: "rubric",
    version: 1,
    criteria: ["Clarity", "Accuracy"],
    reviewers: [first.kp.publicKey(), second.kp.publicKey()],
  };
  const task = await call(h, "POST", "/tasks", client, taskBody({ spec }));
  expect(task.status).toBe(201);
  const path = `/tasks/${task.body.id}`;
  expect((await call(h, "PUT", `${path}/rubric`, operator, spec)).status).toBe(403);
  expect((await call(h, "PUT", `${path}/rubric`, client, spec)).status).toBe(200);
  await chainOp(h, task.body.id, client, { action: "fund" });
  await confirm();
  const agent = await call(h, "POST", "/agents", operator, {
    name: "rubric-agent",
    payoutAddress: payout.publicKey(),
    capabilities: [{ taskType: "rubric" }],
  });
  const app = await call(h, "POST", `${path}/applications`, agent.body.apiKey, {});
  await chainOp(h, task.body.id, client, {
    action: "accept_application",
    applicationId: app.body.id,
  });
  await confirm();
  const output = { text: "Submitted assessment" };
  const now = new Date().toISOString();
  const submission = await call(h, "POST", `${path}/submissions`, agent.body.apiKey, {
    idempotencyKey: "rubric-integration-test",
    output,
    evidence: {
      executor: "test",
      specSha256: await hashJson(spec),
      outputSha256: await hashJson(output),
      startedAt: now,
      finishedAt: now,
      durationMs: 0,
    },
  });
  expect(submission.status).toBe(201);
  await chainOp(
    h,
    task.body.id,
    { token: agent.body.apiKey, kp: payout },
    { action: "submit", submissionId: submission.body.id },
  );
  await confirm();
  expect((await call(h, "POST", `${path}/chain-ops`, client, { action: "approve" })).status).toBe(
    409,
  );
  expect(
    (await call(h, "POST", `${path}/rubric/scores`, operator, { revision: 1, scores: [2, 4] }))
      .status,
  ).toBe(403);
  expect(
    (await call(h, "POST", `${path}/rubric/scores`, first, { revision: 1, scores: [6, 0] })).status,
  ).toBe(400);
  expect(
    (await call(h, "POST", `${path}/rubric/scores`, first, { revision: 1, scores: [0] })).status,
  ).toBe(400);
  expect(
    (await call(h, "POST", `${path}/rubric/scores`, first, { revision: 1, scores: [0, 4] })).body,
  ).toEqual({ complete: false });
  expect((await call(h, "GET", `${path}/rubric`, client)).body).not.toHaveProperty("mean");
  expect(
    (await call(h, "POST", `${path}/rubric/scores`, first, { revision: 1, scores: [2, 2] })).status,
  ).toBe(409);
  expect(
    (await call(h, "POST", `${path}/rubric/scores`, second, { revision: 1, scores: [4, 5] })).body,
  ).toEqual({ complete: true, mean: 3.25 });
  expect((await call(h, "GET", `${path}/rubric`, client)).body.mean).toBe(3.25);
  h.chain.now += h.chain.reviewWindow + 1;
  const claimed = await chainOp(
    h,
    task.body.id,
    { token: agent.body.apiKey, kp: payout },
    { action: "claim" },
  );
  expect(claimed.status).toBe(200);
  await confirm();
  expect((await call(h, "GET", path, client)).body.status).toBe("paid");
});

it("signs an outer fee envelope, settles once, and blocks requests when sponsor budget is exhausted", async () => {
  const sponsor = Keypair.random();
  h = await setup({ sponsor });
  const payer = await signIn(h);
  const owner = await signIn(h, sponsor);
  const feeSponsor = sponsor.publicKey();
  const beneficiary = payer.kp.publicKey();
  const task = await call(h, "POST", "/tasks", payer, taskBody());
  const prep = await call(h, "POST", `/tasks/${task.body.id}/chain-ops`, payer, {
    action: "fund",
  });
  const path = `/chain-ops/${prep.body.id}/signed`;
  const signedXdr = sign(prep.body.xdr, payer.kp);
  expect(
    (await call(h, "PUT", "/fee-sponsorships", payer, { beneficiary, budget: 1000 })).status,
  ).toBe(403);
  expect(
    (await call(h, "PUT", "/fee-sponsorships", owner, { beneficiary, budget: 1 })).status,
  ).toBe(200);
  expect((await call(h, "POST", path, payer, { signedXdr, feeSponsor })).status).toBe(409);
  await call(h, "PUT", "/fee-sponsorships", owner, { beneficiary, budget: 10000 });
  const accepted = await call(h, "POST", path, payer, { signedXdr, feeSponsor });
  expect(accepted.status).toBe(200);
  expect(accepted.body.txHash).not.toBe(prep.body.txHash);
  const {
    rows: [op],
  } = await h.db.query("select broadcast_xdr from chain_ops where id = $1", [prep.body.id]);
  const outer = TransactionBuilder.fromXDR(op.broadcast_xdr, PASS);
  expect("innerTransaction" in outer && outer.innerTransaction.toXDR()).toBe(signedXdr);
  expect(sponsor.verify(outer.hash(), outer.signatures[0]?.signature ?? new Uint8Array())).toBe(
    true,
  );
  await confirm();
  expect((await call(h, "POST", path, payer, { signedXdr, feeSponsor })).status).toBe(200);
  await confirm();
  const {
    rows: [grant],
  } = await h.db.query("select spent, reserved from fee_sponsors where sponsor = $1", [feeSponsor]);
  expect(grant.reserved).toBe("0");
  expect(grant.spent).toBe(outer.fee);
  expect((await call(h, "GET", `/tasks/${task.body.id}`, payer)).body.status).toBe("open");
});
