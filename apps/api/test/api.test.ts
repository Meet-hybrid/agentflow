import { hashJson, type RubricReviewSpec } from "@agentflow/shared";
import { encodeArgs } from "@agentflow/stellar";
import { Account, BASE_FEE, Contract, Keypair, TransactionBuilder } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { requestLogFields } from "../src/app.ts";
import { refreshKeys } from "../src/services/secretsManager.ts";
import {
  expirePreparedOps,
  indexEvents,
  pollSubmittedOps,
  reconcileTasks,
  recordWorkerIteration,
} from "../src/worker.ts";
import {
  buildSubmission,
  call,
  chainOp,
  concurrently,
  type Harness,
  PASS,
  SPEC,
  setup,
  sign,
  signIn,
  taskBody,
  type Who,
} from "./helpers.ts";

let h: Harness;
const log = { info() {}, warn() {}, error() {} };
const worker = () => pollSubmittedOps({ db: h.db, chain: h.chain, log });
const RUBRIC_SPEC: RubricReviewSpec = {
  type: "rubric-review",
  version: 1,
  prompt: "Write a concise summary of the proposal.",
  criteria: [
    { id: "accuracy", title: "Accuracy", description: "The summary reflects the source." },
    { id: "clarity", title: "Clarity", description: "The summary is clear and concise." },
  ],
};

beforeAll(async () => {
  h = await setup({ sponsorEnabled: true, sponsorSecret: Keypair.random().secret() });
});
afterAll(async () => {
  await h?.close();
});

describe("request tracing", () => {
  it("reuses or creates x-trace-id and logs route patterns without URLs", async () => {
    const reused = await h.app.inject({
      method: "GET",
      url: "/health?token=must-not-be-logged",
      headers: { "x-trace-id": "trace-260-reused" },
    });
    expect(reused.headers["x-trace-id"]).toBe("trace-260-reused");

    const generated = await h.app.inject({ method: "GET", url: "/health" });
    expect(generated.headers["x-trace-id"]).toMatch(/^[0-9a-f-]{36}$/);

    const fields = requestLogFields({
      traceId: "trace-260-reused",
      method: "GET",
      route: "/health",
      statusCode: 200,
      durationMs: 3,
    });
    expect(fields).toMatchObject({
      event: "request",
      traceId: "trace-260-reused",
      route: "/health",
      durationMs: 3,
    });
    expect(fields).not.toHaveProperty("url");
  });

  it("propagates the operation trace ID into worker spans", async () => {
    const client = await signIn(h);
    const created = await call(h, "POST", "/tasks", client, taskBody());
    const traceId = "trace-260-operation";
    const prepared = await call(
      h,
      "POST",
      `/tasks/${created.body.id}/chain-ops`,
      client,
      { action: "fund" },
      { "x-trace-id": traceId },
    );
    expect(prepared.status).toBe(201);
    const stored = await h.db.query("select trace_id from chain_ops where id = $1", [
      prepared.body.id,
    ]);
    expect(stored.rows[0].trace_id).toBe(traceId);

    const signed = await call(h, "POST", `/chain-ops/${prepared.body.id}/signed`, client, {
      signedXdr: sign(prepared.body.xdr, client.kp),
    });
    expect(signed.status).toBe(200);
    const entries: unknown[] = [];
    await pollSubmittedOps({
      db: h.db,
      chain: h.chain,
      log: {
        info: (entry: unknown) => entries.push(entry),
        warn() {},
        error() {},
      },
    });
    expect(entries).toContainEqual(expect.objectContaining({ span: "task.confirm", traceId }));
  });
});

interface Agent {
  id: string;
  key: string;
  payout: Keypair;
  operator: Who;
}

async function registerAgent(
  name = `agent-${crypto.randomUUID().slice(0, 8)}`,
  taskType: "csv-aggregate" | "rubric-review" = "csv-aggregate",
): Promise<Agent> {
  const operator = await signIn(h);
  const payout = Keypair.random();
  const res = await call(h, "POST", "/agents", operator, {
    name,
    payoutAddress: payout.publicKey(),
    capabilities: [{ taskType }],
  });
  expect(res.status).toBe(201);
  return { id: res.body.agent.id, key: res.body.apiKey, payout, operator };
}

const agentWho = (a: Agent): Who => ({ token: a.key, kp: a.payout });

/** Timing gaps do not show up every time, so each race runs five times. */
const race = (name: string, fn: () => Promise<void>) => it(name, { repeats: 4 }, fn);

async function releaseTogether<T>(requests: Array<() => Promise<T>>): Promise<T[]> {
  const results = await concurrently(requests);
  return results.map((result) => {
    if (result.status === "rejected") throw result.reason;
    return result.value;
  });
}

async function fundedTask(client?: Who) {
  const c = client ?? (await signIn(h));
  const created = await call(h, "POST", "/tasks", c, taskBody());
  expect(created.status).toBe(201);
  const id = created.body.id as string;
  const funded = await chainOp(h, id, c, { action: "fund" });
  expect(funded.status).toBe(200);
  await worker();
  expect((await call(h, "GET", `/tasks/${id}`)).body.status).toBe("open");
  return { client: c, id };
}

async function assignedTask() {
  const { client, id } = await fundedTask();
  const agent = await registerAgent();
  const app = await call(h, "POST", `/tasks/${id}/applications`, agent.key, {
    message: "I can do this",
  });
  expect(app.status).toBe(201);
  const accepted = await chainOp(h, id, client, {
    action: "accept_application",
    applicationId: app.body.id,
  });
  expect(accepted.status).toBe(200);
  await worker();
  return { client, id, agent };
}

async function submittedTask() {
  const t = await assignedTask();
  const sub = await call(
    h,
    "POST",
    `/tasks/${t.id}/submissions`,
    t.agent.key,
    await buildSubmission(SPEC),
  );
  expect(sub.status).toBe(201);
  const op = await chainOp(h, t.id, agentWho(t.agent), {
    action: "submit",
    submissionId: sub.body.id,
  });
  expect(op.status).toBe(200);
  await worker();
  expect((await call(h, "GET", `/tasks/${t.id}`)).body.status).toBe("under_review");
  return { ...t, submissionId: sub.body.id as string };
}

describe("auth", () => {
  it("signs in with a SEP-10 challenge and rejects reuse", async () => {
    const kp = Keypair.random();
    const ch = await call(h, "POST", "/auth/challenge", null, { address: kp.publicKey() });
    const tx = TransactionBuilder.fromXDR(ch.body.transaction, PASS);
    tx.sign(kp);
    const first = await call(h, "POST", "/auth/token", null, { transaction: tx.toXdr() });
    expect(first.status).toBe(200);
    const me = await call(h, "GET", "/me", first.body.token);
    expect(me.body.user.address).toBe(kp.publicKey());
    const again = await call(h, "POST", "/auth/token", null, { transaction: tx.toXdr() });
    expect(again.status).toBe(401);
  });

  it("rejects a challenge signed by a different key", async () => {
    const kp = Keypair.random();
    const ch = await call(h, "POST", "/auth/challenge", null, { address: kp.publicKey() });
    const res = await call(h, "POST", "/auth/token", null, {
      transaction: sign(ch.body.transaction, Keypair.random()),
    });
    expect(res.status).toBe(401);
  });

  it("signs in a multisig account only after the signer weights meet the threshold", async () => {
    const account = Keypair.random();
    const signerA = Keypair.random();
    const signerB = Keypair.random();
    h.sep10Accounts.set(account.publicKey(), {
      threshold: 3,
      signers: [
        { key: account.publicKey(), weight: 1, type: "ed25519_public_key" },
        { key: signerA.publicKey(), weight: 1, type: "ed25519_public_key" },
        { key: signerB.publicKey(), weight: 2, type: "ed25519_public_key" },
      ],
    });
    const ch = await call(h, "POST", "/auth/challenge", null, { address: account.publicKey() });
    const tx = TransactionBuilder.fromXDR(ch.body.transaction, PASS);

    tx.sign(signerA);
    const partial = await call(h, "POST", "/auth/token", null, { transaction: tx.toXdr() });
    expect(partial.status).toBe(401);
    expect(
      (await h.db.query("select 1 from users where stellar_address = $1", [account.publicKey()]))
        .rowCount,
    ).toBe(0);
    expect(
      (
        await h.db.query(
          `select count(*)::int as n from sessions s
           join users u on u.id = s.user_id where u.stellar_address = $1`,
          [account.publicKey()],
        )
      ).rows[0],
    ).toEqual({ n: 0 });

    // A failed attempt does not consume the challenge; the second signature completes it.
    tx.sign(signerB);
    const full = await call(h, "POST", "/auth/token", null, { transaction: tx.toXdr() });
    expect(full.status).toBe(200);
    expect(full.body.user.address).toBe(account.publicKey());
    expect((await call(h, "GET", "/me", full.body.token)).body.user.address).toBe(
      account.publicKey(),
    );
    expect((await call(h, "POST", "/auth/token", null, { transaction: tx.toXdr() })).status).toBe(
      401,
    );
  });

  it("accepts one multisig signer whose weight alone meets the threshold", async () => {
    const account = Keypair.random();
    const signer = Keypair.random();
    h.sep10Accounts.set(account.publicKey(), {
      threshold: 2,
      signers: [{ key: signer.publicKey(), weight: 2, type: "ed25519_public_key" }],
    });
    const ch = await call(h, "POST", "/auth/challenge", null, { address: account.publicKey() });
    const res = await call(h, "POST", "/auth/token", null, {
      transaction: sign(ch.body.transaction, signer),
    });
    expect(res.status).toBe(200);
    expect(res.body.user.address).toBe(account.publicKey());
  });

  it("rejects a partial multisig signature when the challenge was signed with the previous server key", async () => {
    const account = Keypair.random();
    const cosigner = Keypair.random();
    h.sep10Accounts.set(account.publicKey(), {
      threshold: 2,
      signers: [
        { key: account.publicKey(), weight: 1, type: "ed25519_public_key" },
        { key: cosigner.publicKey(), weight: 1, type: "ed25519_public_key" },
      ],
    });
    const ch = await call(h, "POST", "/auth/challenge", null, { address: account.publicKey() });
    const tx = TransactionBuilder.fromXDR(ch.body.transaction, PASS);
    tx.sign(account);
    const oldSecret = h.config.SEP10_SERVER_SECRET;
    await refreshKeys(h.config, async () => ({ SEP10_SERVER_SECRET: Keypair.random().secret() }));
    try {
      const partial = await call(h, "POST", "/auth/token", null, { transaction: tx.toXdr() });
      expect(partial.status).toBe(401);
      expect(
        (await h.db.query("select 1 from users where stellar_address = $1", [account.publicKey()]))
          .rowCount,
      ).toBe(0);

      tx.sign(cosigner);
      const full = await call(h, "POST", "/auth/token", null, { transaction: tx.toXdr() });
      expect(full.status).toBe(200);
      expect(full.body.user.address).toBe(account.publicKey());
    } finally {
      h.config.SEP10_SERVER_SECRET = oldSecret;
      delete h.config.previous;
    }
  });

  it("rejects bad tokens and rotated agent keys", async () => {
    expect((await call(h, "GET", "/me", "afs_nope")).status).toBe(401);
    const agent = await registerAgent();
    expect((await call(h, "GET", "/me", agent.key)).body.kind).toBe("agent");
    const rotated = await call(h, "POST", `/agents/${agent.id}/keys/rotate`, agent.operator);
    expect((await call(h, "GET", "/me", agent.key)).status).toBe(401);
    expect((await call(h, "GET", "/me", rotated.body.apiKey)).status).toBe(200);
  });
});

describe("task creation", () => {
  it("validates input and keeps drafts private", async () => {
    const client = await signIn(h);
    const bad = await call(
      h,
      "POST",
      "/tasks",
      client,
      taskBody({ spec: { ...SPEC, groupBy: "country" } }),
    );
    expect(bad.status).toBe(400);
    expect(
      (await call(h, "POST", "/tasks", client, taskBody({ reward: { asset: "BTC", amount: "1" } })))
        .status,
    ).toBe(400);
    expect((await call(h, "POST", "/tasks", null, taskBody())).status).toBe(401);

    const draft = await call(h, "POST", "/tasks", client, taskBody());
    expect(draft.body.status).toBe("draft");
    expect(draft.body.reward.baseUnits).toBe("125000000");
    expect((await call(h, "GET", `/tasks/${draft.body.id}`)).status).toBe(404);
    expect((await call(h, "GET", `/tasks/${draft.body.id}`, client)).status).toBe(200);

    const cancelled = await call(h, "POST", `/tasks/${draft.body.id}/cancel`, client);
    expect(cancelled.body.status).toBe("cancelled");
  });

  it("accepts valid rubric tasks and rejects duplicate criterion ids", async () => {
    const client = await signIn(h);
    const valid = await call(
      h,
      "POST",
      "/tasks",
      client,
      taskBody({
        spec: RUBRIC_SPEC,
        title: "Review a proposal",
        acceptanceCriteria: "Provide a concise response that addresses both rubric criteria.",
      }),
    );
    expect(valid.status).toBe(201);
    expect(valid.body.taskType).toBe("rubric-review");

    const invalid = await call(
      h,
      "POST",
      "/tasks",
      client,
      taskBody({
        spec: {
          ...RUBRIC_SPEC,
          criteria: [
            { id: "accuracy", title: "First", description: "First criterion." },
            { id: "accuracy", title: "Second", description: "Second criterion." },
          ],
        },
      }),
    );
    expect(invalid.status).toBe(400);
  });
});

describe("worker health", () => {
  it("reports a healthy worker and indexer state", async () => {
    await recordWorkerIteration(h.db);
    await h.db.query(
      `insert into indexer_state (key, cursor, ledger, updated_at)
       values ('escrow', 'test-cursor', 1234, now())
       on conflict (key) do update set cursor = excluded.cursor, ledger = excluded.ledger`,
    );
    const res = await call(h, "GET", "/health");
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect(res.body.workerStale).toBe(false);
    expect(res.body.workerLastSuccessAt).toBeTruthy();
    expect(res.body.indexerLedger).toBe(1234);
    expect(res.body.staleSubmittedOps).toBe(0);
  });

  it("reports stale worker progress and old submitted operations", async () => {
    const t = await fundedTask();
    await h.db.query(
      `insert into indexer_state (key, cursor, ledger, updated_at)
       values ('worker', $1, null, now())
       on conflict (key) do update set cursor = excluded.cursor, updated_at = now()`,
      [new Date(Date.now() - 5 * 60_000).toISOString()],
    );
    const res = await call(h, "GET", "/health");
    expect(res.status).toBe(200);
    expect(res.body.workerStale).toBe(true);

    await h.db.query(
      `update chain_ops set status = 'submitted', submitted_at = now() - interval '11 minutes'
       where task_id = $1 and action = 'fund'`,
      [t.id],
    );
    const stale = await call(h, "GET", "/health");
    expect(stale.body.staleSubmittedOps).toBeGreaterThanOrEqual(1);
  });
});

describe("full task-to-payment workflow", () => {
  it("collects one score per reviewer and stores the arithmetic mean", async () => {
    const client = await signIn(h);
    const firstReviewer = await signIn(h);
    const secondReviewer = await signIn(h);
    const outsider = await signIn(h);
    const agent = await registerAgent(undefined, "rubric-review");
    const created = await call(
      h,
      "POST",
      "/tasks",
      client,
      taskBody({
        spec: RUBRIC_SPEC,
        title: "Review a proposal",
        acceptanceCriteria: "Provide a concise response that addresses both rubric criteria.",
        isPrivate: true,
        invitedAddresses: [
          agent.payout.publicKey(),
          firstReviewer.kp.publicKey(),
          secondReviewer.kp.publicKey(),
        ],
      }),
    );
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    await chainOp(h, id, client, { action: "fund" });
    await worker();

    const application = await call(h, "POST", `/tasks/${id}/applications`, agent.key, {
      message: "I can complete this proposal review",
    });
    const accepted = await chainOp(h, id, client, {
      action: "accept_application",
      applicationId: application.body.id,
    });
    expect(accepted.status).toBe(200);
    await worker();

    const output = { response: "A clear and accurate proposal summary." };
    const submission = await call(h, "POST", `/tasks/${id}/submissions`, agent.key, {
      idempotencyKey: crypto.randomUUID(),
      output,
      evidence: {
        executor: "test",
        specSha256: await hashJson(RUBRIC_SPEC),
        outputSha256: await hashJson(output),
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: 1,
      },
    });
    expect(submission.status).toBe(201);
    expect(submission.body.verification).toMatchObject({ method: "output-schema", matches: true });
    const submitted = await chainOp(h, id, agentWho(agent), {
      action: "submit",
      submissionId: submission.body.id,
    });
    expect(submitted.status).toBe(200);
    await worker();
    expect((await call(h, "GET", `/tasks/${id}`, firstReviewer)).body.status).toBe("under_review");

    const firstScores = [
      { criterionId: "accuracy", score: 5 },
      { criterionId: "clarity", score: 4 },
    ];
    const first = await call(h, "POST", `/tasks/${id}/rubric-reviews`, firstReviewer, {
      submissionId: submission.body.id,
      scores: firstScores,
    });
    expect(first.status).toBe(201);
    expect(first.body.finalScore).toBe(4.5);
    expect(first.body.reviewCount).toBe(1);

    expect(
      (
        await call(h, "POST", `/tasks/${id}/rubric-reviews`, outsider, {
          submissionId: submission.body.id,
          scores: firstScores,
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call(h, "POST", `/tasks/${id}/rubric-reviews`, agent.operator, {
          submissionId: submission.body.id,
          scores: firstScores,
        })
      ).status,
    ).toBe(403);
    expect(
      (
        await call(h, "POST", `/tasks/${id}/rubric-reviews`, firstReviewer, {
          submissionId: submission.body.id,
          scores: [{ criterionId: "unknown", score: 5 }],
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call(h, "POST", `/tasks/${id}/rubric-reviews`, firstReviewer, {
          submissionId: submission.body.id,
          scores: firstScores,
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await call(h, "POST", `/tasks/${id}/rubric-reviews`, client, {
          submissionId: submission.body.id,
          scores: firstScores,
        })
      ).status,
    ).toBe(403);

    const second = await call(h, "POST", `/tasks/${id}/rubric-reviews`, secondReviewer, {
      submissionId: submission.body.id,
      scores: [
        { criterionId: "accuracy", score: 3 },
        { criterionId: "clarity", score: 2 },
      ],
    });
    expect(second.status).toBe(201);
    expect(second.body.finalScore).toBe(3.5);
    expect(second.body.reviewCount).toBe(2);

    const history = await call(h, "GET", `/tasks/${id}/history`, secondReviewer);
    expect(history.body.submissions[0].output).toEqual(output);
    expect(history.body.submissions[0].rubric_final_score).toBeUndefined();
    expect(history.body.rubricReviews).toEqual([]);
    expect(JSON.stringify(history.body.events)).not.toContain("finalScore");
    const clientHistory = await call(h, "GET", `/tasks/${id}/history`, client);
    expect(clientHistory.body.submissions[0].rubric_final_score).toBe("3.50");
    expect(clientHistory.body.submissions[0].rubric_review_count).toBe(2);
    expect(clientHistory.body.rubricReviews).toHaveLength(2);
  });

  it("funds, assigns, executes, submits, approves and pays", async () => {
    const t = await submittedTask();
    const history = await call(h, "GET", `/tasks/${t.id}/history`, t.client);
    const submission = history.body.submissions[0];
    expect(submission.verification.matches).toBe(true);
    expect(submission.status).toBe("submitted");

    const prep = await call(h, "POST", `/tasks/${t.id}/chain-ops`, t.client, { action: "approve" });
    expect(prep.status).toBe(201);
    expect(prep.body.signer).toBe(t.client.kp.publicKey());
    h.chain.next = "drop"; // keep it in flight to observe the pending status
    const sent = await call(h, "POST", `/chain-ops/${prep.body.id}/signed`, t.client, {
      signedXdr: sign(prep.body.xdr, t.client.kp),
    });
    expect(sent.body.status).toBe("submitted");
    expect((await call(h, "GET", `/tasks/${t.id}`)).body.status).toBe("approved");

    h.chain.include(prep.body.txHash);
    await worker();
    const done = await call(h, "GET", `/tasks/${t.id}/history`, t.client);
    expect(done.body.task.status).toBe("paid");
    expect(done.body.reviews[0].decision).toBe("approved");
    expect(done.body.submissions[0].status).toBe("approved");
    expect(done.body.chainOps.every((o: { status: string }) => o.status === "confirmed")).toBe(
      true,
    );
    expect(done.body.chainOps.map((o: { action: string }) => o.action)).toEqual([
      "fund",
      "accept_application",
      "submit",
      "approve",
    ]);

    // No second payment.
    const again = await call(h, "POST", `/tasks/${t.id}/chain-ops`, t.client, {
      action: "approve",
    });
    expect(again.status).toBe(409);
  });
});

describe("authorization", () => {
  it("only the client can approve, and only the assigned agent can submit", async () => {
    const t = await submittedTask();
    const stranger = await signIn(h);
    expect(
      (await call(h, "POST", `/tasks/${t.id}/chain-ops`, stranger, { action: "approve" })).status,
    ).toBe(403);
    expect(
      (await call(h, "POST", `/tasks/${t.id}/chain-ops`, t.agent.key, { action: "approve" }))
        .status,
    ).toBe(403);

    const other = await registerAgent();
    const sub = await call(
      h,
      "POST",
      `/tasks/${t.id}/submissions`,
      other.key,
      await buildSubmission(SPEC),
    );
    expect(sub.status).toBe(403);
  });

  it("an agent cannot apply to its operator's own task", async () => {
    const agent = await registerAgent();
    const { id } = await fundedTask(agent.operator);
    expect((await call(h, "POST", `/tasks/${id}/applications`, agent.key, {})).status).toBe(403);
  });

  it("rejects a tampered or wrongly signed transaction", async () => {
    const t = await submittedTask();
    const prep = await call(h, "POST", `/tasks/${t.id}/chain-ops`, t.client, { action: "approve" });
    const wrongSigner = await call(h, "POST", `/chain-ops/${prep.body.id}/signed`, t.client, {
      signedXdr: sign(prep.body.xdr, Keypair.random()),
    });
    expect(wrongSigner.status).toBe(400);

    // A different, validly signed transaction (refund instead of approve).
    const task = await call(h, "GET", `/tasks/${t.id}`);
    const other = new TransactionBuilder(new Account(t.client.kp.publicKey(), "7"), {
      fee: BASE_FEE,
      networkPassphrase: PASS,
    })
      .addOperation(
        new Contract(h.chain.contractId).call(
          "refund",
          ...encodeArgs({ fn: "refund", taskId: task.body.onchainId }),
        ),
      )
      .setTimeout(300)
      .build();
    other.sign(t.client.kp);
    const swapped = await call(h, "POST", `/chain-ops/${prep.body.id}/signed`, t.client, {
      signedXdr: other.toXdr(),
    });
    expect(swapped.status).toBe(400);
    expect((await call(h, "GET", `/tasks/${t.id}`)).body.status).toBe("under_review");
  });

  it("only the arbiter resolves disputes", async () => {
    const t = await submittedTask();
    expect(
      (await chainOp(h, t.id, agentWho(t.agent), { action: "dispute", reason: "fair work" }))
        .status,
    ).toBe(200);
    await worker();
    expect((await call(h, "GET", `/tasks/${t.id}`)).body.status).toBe("disputed");

    const resolve = { action: "resolve", payeeBps: 6000, reason: "partially meets criteria" };
    expect((await call(h, "POST", `/tasks/${t.id}/chain-ops`, t.client, resolve)).status).toBe(403);
    const arbiter = await signIn(h, h.arbiter);
    const disputes = await call(h, "GET", "/arbiter/disputes", arbiter);
    expect(disputes.body.some((d: { task_id: string }) => d.task_id === t.id)).toBe(true);
    expect((await chainOp(h, t.id, arbiter, resolve)).status).toBe(200);
    await worker();
    const history = await call(h, "GET", `/tasks/${t.id}/history`, arbiter);
    expect(history.body.task.status).toBe("resolved");
    expect(history.body.disputes[0]).toMatchObject({ status: "resolved", payee_bps: 6000 });
  });
});

describe("transaction failures never become payments", () => {
  async function prepareFund() {
    const client = await signIn(h);
    const created = await call(h, "POST", "/tasks", client, taskBody());
    const prepared = await call(h, "POST", `/tasks/${created.body.id}/chain-ops`, client, {
      action: "fund",
    });
    expect(prepared.status).toBe(201);
    return { client, prepared };
  }

  it("rejects a sponsored transaction that does not match the prepared operation", async () => {
    const first = await prepareFund();
    const other = await prepareFund();
    const result = await call(
      h,
      "POST",
      `/chain-ops/${first.prepared.body.id}/signed`,
      first.client,
      { signedXdr: sign(other.prepared.body.xdr, first.client.kp), sponsor: true },
    );
    expect(result.status).toBe(400);
    const row = await h.db.query("select status from chain_ops where id = $1", [
      first.prepared.body.id,
    ]);
    expect(row.rows[0].status).toBe("prepared");
  });

  it("does not submit the original transaction when fee-bump creation fails", async () => {
    const { client, prepared } = await prepareFund();
    const sponsorSecret = h.config.SPONSOR_SECRET;
    const sentCount = h.chain.sent.length;
    h.config.SPONSOR_SECRET = `S${"A".repeat(55)}`;
    try {
      const result = await call(h, "POST", `/chain-ops/${prepared.body.id}/signed`, client, {
        signedXdr: sign(prepared.body.xdr, client.kp),
        sponsor: true,
      });
      expect(result.status).toBe(400);
      const row = await h.db.query("select status from chain_ops where id = $1", [
        prepared.body.id,
      ]);
      expect(row.rows[0].status).toBe("prepared");
      expect(h.chain.sent).toHaveLength(sentCount);
    } finally {
      h.config.SPONSOR_SECRET = sponsorSecret;
    }
  });

  it("sponsors a transaction with a realistic resource fee, up to the limit", async () => {
    try {
      h.chain.resourceFee = 950_000;
      const ok = await prepareFund();
      expect(ok.prepared.body.sponsorship).toEqual({
        network: h.config.STELLAR_NETWORK_PASSPHRASE,
        maxFee: h.config.SPONSOR_MAX_FEE,
      });
      const accepted = await call(
        h,
        "POST",
        `/chain-ops/${ok.prepared.body.id}/signed`,
        ok.client,
        { signedXdr: sign(ok.prepared.body.xdr, ok.client.kp), sponsor: true },
      );
      expect(accepted.body).toMatchObject({ status: "submitted", sponsored: true });

      h.chain.resourceFee = h.config.SPONSOR_MAX_FEE;
      const tooHigh = await prepareFund();
      const sentCount = h.chain.sent.length;
      const refused = await call(
        h,
        "POST",
        `/chain-ops/${tooHigh.prepared.body.id}/signed`,
        tooHigh.client,
        { signedXdr: sign(tooHigh.prepared.body.xdr, tooHigh.client.kp), sponsor: true },
      );
      expect(refused.status).toBe(400);
      expect(refused.body.error.message).toContain("exceeds configured maximum");
      expect(h.chain.sent).toHaveLength(sentCount);
    } finally {
      h.chain.resourceFee = 0;
    }
  });

  it("refuses to sponsor when sponsorship is off", async () => {
    h.config.SPONSOR_ENABLED = false;
    try {
      const { client, prepared } = await prepareFund();
      expect(prepared.body.sponsorship).toBeNull();
      const result = await call(h, "POST", `/chain-ops/${prepared.body.id}/signed`, client, {
        signedXdr: sign(prepared.body.xdr, client.kp),
        sponsor: true,
      });
      expect(result.status).toBe(400);
      expect(result.body.error.message).toContain("not enabled");
    } finally {
      h.config.SPONSOR_ENABLED = true;
    }
  });

  it("marks a rejected sponsored submission failed", async () => {
    const { client, prepared } = await prepareFund();
    h.chain.next = "send_error";
    const result = await call(h, "POST", `/chain-ops/${prepared.body.id}/signed`, client, {
      signedXdr: sign(prepared.body.xdr, client.kp),
      sponsor: true,
    });
    expect(result.status).toBe(200);
    expect(result.body).toMatchObject({ status: "failed", sponsored: true });
  });

  it("expires a sponsored transaction before sending it", async () => {
    const { client, prepared } = await prepareFund();
    await h.db.query("update chain_ops set max_time = now() - interval '1 second' where id = $1", [
      prepared.body.id,
    ]);
    const result = await call(h, "POST", `/chain-ops/${prepared.body.id}/signed`, client, {
      signedXdr: sign(prepared.body.xdr, client.kp),
      sponsor: true,
    });
    expect(result.status).toBe(409);
    expect(result.body.error.code).toBe("TX_EXPIRED");
    const row = await h.db.query("select status from chain_ops where id = $1", [prepared.body.id]);
    expect(row.rows[0].status).toBe("expired");
  });

  it("retries a sponsored submission idempotently without resending", async () => {
    const { client, prepared } = await prepareFund();
    const body = { signedXdr: sign(prepared.body.xdr, client.kp), sponsor: true };
    const first = await call(h, "POST", `/chain-ops/${prepared.body.id}/signed`, client, body);
    const sentCount = h.chain.sent.length;
    const retry = await call(h, "POST", `/chain-ops/${prepared.body.id}/signed`, client, body);
    expect(first.body).toMatchObject({ status: "submitted", sponsored: true });
    expect(retry.body).toMatchObject({ status: "submitted", sponsored: true });
    expect(h.chain.sent).toHaveLength(sentCount);
  });

  it("reverts a failed release to under_review", async () => {
    const t = await submittedTask();
    h.chain.next = "fail";
    const sent = await chainOp(h, t.id, t.client, { action: "approve" });
    expect(sent.status).toBe(200);
    await worker();
    const after = await call(h, "GET", `/tasks/${t.id}/history`, t.client);
    expect(after.body.task.status).toBe("under_review");
    expect(after.body.chainOps.at(-1).status).toBe("failed");
    expect(after.body.reviews).toHaveLength(0);
  });

  it("expires a transaction never included before its time bounds", async () => {
    const t = await submittedTask();
    h.chain.next = "drop";
    const sent = await chainOp(h, t.id, t.client, { action: "approve" });
    expect(sent.body.status).toBe("submitted");
    await worker();
    expect((await call(h, "GET", `/tasks/${t.id}`)).body.status).toBe("approved"); // still unknown

    h.chain.closeTime = Math.floor(Date.now() / 1000) + 400; // network moved past max time
    try {
      await worker();
    } finally {
      h.chain.closeTime = Math.floor(Date.now() / 1000);
    }
    const after = await call(h, "GET", `/tasks/${t.id}/history`, t.client);
    expect(after.body.task.status).toBe("under_review");
    expect(after.body.chainOps.at(-1).status).toBe("expired");
  });

  it("treats an ambiguous send as pending until the network answers", async () => {
    const t = await submittedTask();
    h.chain.next = "try_later";
    const sent = await chainOp(h, t.id, t.client, { action: "approve" });
    expect(sent.body.status).toBe("submitted");
    await worker(); // resends; the fake includes it this time
    await worker();
    expect((await call(h, "GET", `/tasks/${t.id}`)).body.status).toBe("paid");
  });

  it("marks a send rejected by the network as failed immediately", async () => {
    const t = await submittedTask();
    h.chain.next = "send_error";
    const sent = await chainOp(h, t.id, t.client, { action: "approve" });
    expect(sent.body.status).toBe("failed");
    expect((await call(h, "GET", `/tasks/${t.id}`)).body.status).toBe("under_review");
  });

  it("surfaces contract errors at preparation time", async () => {
    const t = await assignedTask();
    const res = await call(h, "POST", `/tasks/${t.id}/chain-ops`, t.client, { action: "refund" });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe("ESCROW_DEADLINENOTPASSED");
  });
});

describe("idempotency and races", () => {
  it("extends deadlines for the client, enforces permissions/states, and reconciles idempotently", async () => {
    const t = await fundedTask();
    const task = (await call(h, "GET", `/tasks/${t.id}`, t.client)).body;
    const newDeadline = new Date(new Date(task.deadline).getTime() + 86_400_000).toISOString();

    const stranger = await signIn(h);
    expect(
      (
        await call(h, "POST", `/tasks/${t.id}/chain-ops`, stranger, {
          action: "extend_deadline",
          newDeadline,
        })
      ).status,
    ).toBe(403);

    const first = await call(h, "POST", `/tasks/${t.id}/chain-ops`, t.client, {
      action: "extend_deadline",
      newDeadline,
    });
    expect(first.status).toBe(201);
    const repeated = await call(h, "POST", `/tasks/${t.id}/chain-ops`, t.client, {
      action: "extend_deadline",
      newDeadline,
    });
    expect(repeated.body.id).toBe(first.body.id);

    const sent = await call(h, "POST", `/chain-ops/${first.body.id}/signed`, t.client, {
      signedXdr: sign(first.body.xdr, t.client.kp),
    });
    expect(sent.status).toBe(200);
    await worker();
    const updated = (await call(h, "GET", `/tasks/${t.id}`, t.client)).body;
    expect(updated.deadline).toBe(newDeadline);
  });

  it("rejects deadline extension in terminal task states", async () => {
    const t = await fundedTask();
    const task = (await call(h, "GET", `/tasks/${t.id}`, t.client)).body;
    h.chain.direct(t.client.kp.publicKey(), { fn: "refund", taskId: task.onchainId });
    await h.db.query("update tasks set last_synced_at = null where id = $1", [t.id]);
    await reconcileTasks({ db: h.db, chain: h.chain, log }, 0);
    const newDeadline = new Date(new Date(task.deadline).getTime() + 86_400_000).toISOString();
    expect(
      (
        await call(h, "POST", `/tasks/${t.id}/chain-ops`, t.client, {
          action: "extend_deadline",
          newDeadline,
        })
      ).status,
    ).toBe(409);
  });

  it("returns the same prepared transaction for a repeated request", async () => {
    const t = await submittedTask();
    const a = await call(h, "POST", `/tasks/${t.id}/chain-ops`, t.client, { action: "approve" });
    const b = await call(h, "POST", `/tasks/${t.id}/chain-ops`, t.client, { action: "approve" });
    expect(b.body.id).toBe(a.body.id);
    expect(b.body.txHash).toBe(a.body.txHash);
  });

  it("deduplicates applications and submissions", async () => {
    const t = await assignedTask();
    const again = await call(h, "POST", `/tasks/${t.id}/applications`, t.agent.key, {});
    expect(again.body.status).toBe("accepted");
    const body = await buildSubmission(SPEC, "same-key-123");
    const one = await call(h, "POST", `/tasks/${t.id}/submissions`, t.agent.key, body);
    const two = await call(h, "POST", `/tasks/${t.id}/submissions`, t.agent.key, body);
    expect(two.body.id).toBe(one.body.id);
    expect(two.body.attempt).toBe(1);
  });

  it("a superseded transaction cannot be submitted", async () => {
    const t = await submittedTask();
    const approve = await call(h, "POST", `/tasks/${t.id}/chain-ops`, t.client, {
      action: "approve",
    });
    const dispute = await call(h, "POST", `/tasks/${t.id}/chain-ops`, t.agent.key, {
      action: "dispute",
      reason: "racing",
    });
    expect(dispute.status).toBe(201);
    const late = await call(h, "POST", `/chain-ops/${approve.body.id}/signed`, t.client, {
      signedXdr: sign(approve.body.xdr, t.client.kp),
    });
    expect(late.status).toBe(409);
  });

  it("only one transaction per task can be in flight", async () => {
    const t = await submittedTask();
    h.chain.next = "drop";
    const sent = await chainOp(h, t.id, t.client, { action: "approve" });
    expect(sent.body.status).toBe("submitted");
    const second = await call(h, "POST", `/tasks/${t.id}/chain-ops`, t.agent.key, {
      action: "dispute",
      reason: "x",
    });
    expect(second.status).toBe(409);
    expect(second.body.error.code).toBe("TX_IN_FLIGHT");
    h.chain.include(sent.body.txHash);
    await worker();
  });

  race("records both agents applying to the same task when released together", async () => {
    const { client, id } = await fundedTask();
    const agents = [await registerAgent(), await registerAgent()];
    const applications = await releaseTogether(
      agents.map((agent) => () => call(h, "POST", `/tasks/${id}/applications`, agent.key, {})),
    );

    expect(applications.map((application) => application.status)).toEqual([201, 201]);
    expect(new Set(applications.map((application) => application.body.id)).size).toBe(2);
    const saved = await call(h, "GET", `/tasks/${id}/applications`, client);
    expect(saved.body).toHaveLength(2);
    expect(saved.body.map((application: { status: string }) => application.status)).toEqual([
      "pending",
      "pending",
    ]);
    const events = await h.db.query<{ n: number }>(
      "select count(*)::int as n from task_events where task_id=$1 and action='apply'",
      [id],
    );
    expect(events.rows[0]?.n).toBe(2);
  });

  race("turns simultaneous accepts of one application into one chain operation", async () => {
    const { client, id } = await fundedTask();
    const applicant = await registerAgent();
    const application = await call(h, "POST", `/tasks/${id}/applications`, applicant.key, {});
    const accepts = await releaseTogether([
      () =>
        call(h, "POST", `/tasks/${id}/chain-ops`, client, {
          action: "accept_application",
          applicationId: application.body.id,
        }),
      () =>
        call(h, "POST", `/tasks/${id}/chain-ops`, client, {
          action: "accept_application",
          applicationId: application.body.id,
        }),
    ]);

    expect(accepts.map((result) => result.status)).toEqual([201, 201]);
    expect(accepts[0]?.body.id).toBe(accepts[1]?.body.id);
    expect(accepts[0]?.body.txHash).toBe(accepts[1]?.body.txHash);
    const savedOps = await h.db.query<{ n: number }>(
      "select count(*)::int as n from chain_ops where task_id=$1 and action='accept_application'",
      [id],
    );
    expect(savedOps.rows[0]?.n).toBe(1);
    const preparedEvents = await h.db.query<{ n: number }>(
      "select count(*)::int as n from task_events where task_id=$1 and action='prepare_accept_application'",
      [id],
    );
    expect(preparedEvents.rows[0]?.n).toBe(1);

    const preparedAccept = accepts[0];
    if (!preparedAccept) throw new Error("missing prepared accept operation");
    const accepted = await call(h, "POST", `/chain-ops/${preparedAccept.body.id}/signed`, client, {
      signedXdr: sign(preparedAccept.body.xdr, client.kp),
    });
    expect(accepted.status).toBe(200);
    await worker();
    const savedApps = await call(h, "GET", `/tasks/${id}/applications`, client);
    expect(
      savedApps.body.filter((app: { status: string }) => app.status === "accepted"),
    ).toHaveLength(1);
    expect(
      savedApps.body.find((app: { status: string }) => app.status === "accepted")?.agent_id,
    ).toBe(applicant.id);
    const funded = (await call(h, "GET", `/tasks/${id}`, client)).body;
    expect((await h.chain.readTask(funded.onchainId))?.payee).toBe(applicant.payout.publicKey());
  });

  race("lets only one of simultaneous approve and reject operations take effect", async () => {
    const t = await submittedTask();
    const sentBefore = h.chain.sent.length;
    const prepared = await releaseTogether([
      () =>
        call(h, "POST", `/tasks/${t.id}/chain-ops`, t.client, {
          action: "approve",
        }),
      () =>
        call(h, "POST", `/tasks/${t.id}/chain-ops`, t.client, {
          action: "reject",
          reason: "Please revise the work",
        }),
    ]);
    expect(prepared.map((result) => result.status)).toEqual([201, 201]);
    expect(prepared[0]?.body.id).not.toBe(prepared[1]?.body.id);

    const submitted = await releaseTogether(
      prepared.map(
        (op) => () =>
          call(h, "POST", `/chain-ops/${op.body.id}/signed`, t.client, {
            signedXdr: sign(op.body.xdr, t.client.kp),
          }),
      ),
    );
    expect(submitted.map((result) => result.status).sort()).toEqual([200, 409]);
    await worker();

    const winnerIndex = submitted.findIndex((result) => result.status === 200);
    const winner = prepared[winnerIndex]?.body.action as "approve" | "reject";
    const savedOps = await h.db.query<{ action: string; status: string }>(
      "select action,status from chain_ops where id=any($1::uuid[])",
      [prepared.map((op) => op.body.id)],
    );
    expect(savedOps.rows.filter((op) => op.status === "confirmed")).toHaveLength(1);
    expect(savedOps.rows.find((op) => op.status === "confirmed")?.action).toBe(winner);
    expect(savedOps.rows.filter((op) => op.status === "superseded")).toHaveLength(1);
    expect(h.chain.sent.slice(sentBefore)).toHaveLength(1);
    expect((await call(h, "GET", `/tasks/${t.id}`, t.client)).body.status).toBe(
      winner === "approve" ? "paid" : "rejected",
    );
    const reviews = await h.db.query<{ decision: string }>(
      "select decision from reviews where task_id=$1",
      [t.id],
    );
    expect(reviews.rows).toEqual([{ decision: winner === "approve" ? "approved" : "rejected" }]);
    const history = await h.db.query<{ n: number }>(
      "select count(*)::int as n from task_events where task_id=$1 and action in ('approve_confirmed','reject_confirmed')",
      [t.id],
    );
    expect(history.rows[0]?.n).toBe(1);
  });

  race("lets only one of simultaneous approve and dispute operations take effect", async () => {
    const t = await submittedTask();
    const sentBefore = h.chain.sent.length;
    const prepared = await releaseTogether([
      () => call(h, "POST", `/tasks/${t.id}/chain-ops`, t.client, { action: "approve" }),
      () =>
        call(h, "POST", `/tasks/${t.id}/chain-ops`, t.agent.key, {
          action: "dispute",
          reason: "The submission needs review",
        }),
    ]);
    expect(prepared.map((result) => result.status)).toEqual([201, 201]);

    const signers: Who[] = [t.client, agentWho(t.agent)];
    const submitted = await releaseTogether(
      prepared.map((op, index) => {
        const signer = signers[index];
        if (!signer) throw new Error("missing operation signer");
        return () =>
          call(h, "POST", `/chain-ops/${op.body.id}/signed`, signer, {
            signedXdr: sign(op.body.xdr, signer.kp),
          });
      }),
    );
    expect(submitted.map((result) => result.status).sort()).toEqual([200, 409]);
    await worker();

    const winnerIndex = submitted.findIndex((result) => result.status === 200);
    const winner = prepared[winnerIndex]?.body.action as "approve" | "dispute";
    const savedOps = await h.db.query<{ action: string; status: string }>(
      "select action,status from chain_ops where id=any($1::uuid[])",
      [prepared.map((op) => op.body.id)],
    );
    expect(savedOps.rows.filter((op) => op.status === "confirmed")).toHaveLength(1);
    expect(savedOps.rows.find((op) => op.status === "confirmed")?.action).toBe(winner);
    expect(savedOps.rows.filter((op) => op.status === "superseded")).toHaveLength(1);
    expect(h.chain.sent.slice(sentBefore)).toHaveLength(1);
    expect((await call(h, "GET", `/tasks/${t.id}`, t.client)).body.status).toBe(
      winner === "approve" ? "paid" : "disputed",
    );
    const disputes = await h.db.query<{ n: number; status: string | null }>(
      "select count(*)::int as n, min(status) as status from disputes where task_id=$1",
      [t.id],
    );
    expect(disputes.rows[0]).toEqual(
      winner === "dispute" ? { n: 1, status: "open" } : { n: 0, status: null },
    );
  });

  race("deduplicates simultaneous disputes initiated by both task parties", async () => {
    const t = await submittedTask();
    const sentBefore = h.chain.sent.length;
    const prepared = await releaseTogether([
      () =>
        call(h, "POST", `/tasks/${t.id}/chain-ops`, t.client, {
          action: "dispute",
          reason: "Client dispute",
        }),
      () =>
        call(h, "POST", `/tasks/${t.id}/chain-ops`, t.agent.key, {
          action: "dispute",
          reason: "Payee dispute",
        }),
    ]);
    expect(prepared.map((result) => result.status)).toEqual([201, 201]);
    expect(prepared[0]?.body.id).not.toBe(prepared[1]?.body.id);

    const signers: Who[] = [t.client, agentWho(t.agent)];
    const submitted = await releaseTogether(
      prepared.map((op, index) => {
        const signer = signers[index];
        if (!signer) throw new Error("missing operation signer");
        return () =>
          call(h, "POST", `/chain-ops/${op.body.id}/signed`, signer, {
            signedXdr: sign(op.body.xdr, signer.kp),
          });
      }),
    );
    expect(submitted.map((result) => result.status).sort()).toEqual([200, 409]);
    await worker();

    const savedOps = await h.db.query<{ status: string }>(
      "select status from chain_ops where id=any($1::uuid[])",
      [prepared.map((op) => op.body.id)],
    );
    expect(savedOps.rows.map((op) => op.status).sort()).toEqual(["confirmed", "superseded"]);
    expect(h.chain.sent.slice(sentBefore)).toHaveLength(1);
    expect((await call(h, "GET", `/tasks/${t.id}`, t.client)).body.status).toBe("disputed");
    const disputes = await h.db.query<{ status: string; reason: string }>(
      "select status,reason from disputes where task_id=$1",
      [t.id],
    );
    expect(disputes.rows).toHaveLength(1);
    expect(disputes.rows[0]?.status).toBe("open");
    expect(["Client dispute", "Payee dispute"]).toContain(disputes.rows[0]?.reason);
    const history = await h.db.query<{ n: number }>(
      "select count(*)::int as n from task_events where task_id=$1 and action='dispute_confirmed'",
      [t.id],
    );
    expect(history.rows[0]?.n).toBe(1);
  });

  race("deduplicates simultaneous resolutions with one chain winner", async () => {
    const t = await submittedTask();
    const dispute = await chainOp(h, t.id, t.client, {
      action: "dispute",
      reason: "Needs arbitration",
    });
    expect(dispute.status).toBe(200);
    await worker();
    const arbiter = await signIn(h, h.arbiter);
    const sentBefore = h.chain.sent.length;
    const onchainId = (await call(h, "GET", `/tasks/${t.id}`, t.client)).body.onchainId;
    const resolvedEventsBefore = h.chain.emitted.filter(
      (event) => event.taskId === onchainId,
    ).length;
    const decisions = [
      { payeeBps: 4000, reason: "Decision A" },
      { payeeBps: 6500, reason: "Decision B" },
    ];
    const prepared = await releaseTogether(
      decisions.map(
        (decision) => () =>
          call(h, "POST", `/tasks/${t.id}/chain-ops`, arbiter, { action: "resolve", ...decision }),
      ),
    );
    expect(prepared.map((result) => result.status)).toEqual([201, 201]);
    expect(prepared[0]?.body.id).not.toBe(prepared[1]?.body.id);

    const submitted = await releaseTogether(
      prepared.map(
        (op) => () =>
          call(h, "POST", `/chain-ops/${op.body.id}/signed`, arbiter, {
            signedXdr: sign(op.body.xdr, arbiter.kp),
          }),
      ),
    );
    expect(submitted.map((result) => result.status).sort()).toEqual([200, 409]);
    await worker();

    const winnerIndex = submitted.findIndex((result) => result.status === 200);
    const winner = decisions[winnerIndex];
    const savedOps = await h.db.query<{ status: string }>(
      "select status from chain_ops where id=any($1::uuid[])",
      [prepared.map((op) => op.body.id)],
    );
    expect(savedOps.rows.map((op) => op.status).sort()).toEqual(["confirmed", "superseded"]);
    expect(h.chain.sent.slice(sentBefore)).toHaveLength(1);
    const savedDisputes = await h.db.query<{
      status: string;
      payee_bps: number;
      resolution_reason: string;
    }>("select status,payee_bps,resolution_reason from disputes where task_id=$1", [t.id]);
    expect(savedDisputes.rows).toEqual([
      {
        status: "resolved",
        payee_bps: winner?.payeeBps,
        resolution_reason: winner?.reason,
      },
    ]);
    expect((await call(h, "GET", `/tasks/${t.id}`, t.client)).body.status).toBe("resolved");
    expect(
      h.chain.emitted.filter((event) => event.taskId === onchainId).length - resolvedEventsBefore,
    ).toBe(1);
    const history = await h.db.query<{ n: number }>(
      "select count(*)::int as n from task_events where task_id=$1 and action='resolve_confirmed'",
      [t.id],
    );
    expect(history.rows[0]?.n).toBe(1);
  });

  race("reuses one prepared transaction for simultaneous identical prepares", async () => {
    const t = await submittedTask();
    const prepared = await releaseTogether([
      () => call(h, "POST", `/tasks/${t.id}/chain-ops`, t.client, { action: "approve" }),
      () => call(h, "POST", `/tasks/${t.id}/chain-ops`, t.client, { action: "approve" }),
    ]);
    expect(prepared.map((result) => result.status)).toEqual([201, 201]);
    expect(prepared[0]?.body.id).toBe(prepared[1]?.body.id);
    expect(prepared[0]?.body.txHash).toBe(prepared[1]?.body.txHash);
    const rows = await h.db.query<{ n: number }>(
      "select count(*)::int as n from chain_ops where task_id=$1 and action='approve'",
      [t.id],
    );
    expect(rows.rows[0]?.n).toBe(1);
    const events = await h.db.query<{ n: number }>(
      "select count(*)::int as n from task_events where task_id=$1 and action='prepare_approve'",
      [t.id],
    );
    expect(events.rows[0]?.n).toBe(1);

    expect(
      (
        await call(h, "POST", `/chain-ops/${prepared[0]?.body.id}/signed`, t.client, {
          signedXdr: sign(prepared[0]?.body.xdr, t.client.kp),
        })
      ).status,
    ).toBe(200);
    await worker();
    expect((await call(h, "GET", `/tasks/${t.id}`, t.client)).body.status).toBe("paid");
  });

  race("stores one submission when simultaneous requests share an idempotency key", async () => {
    const t = await assignedTask();
    const body = await buildSubmission(SPEC, "race-idempotency-key");
    const submissions = await releaseTogether([
      () => call(h, "POST", `/tasks/${t.id}/submissions`, t.agent.key, body),
      () => call(h, "POST", `/tasks/${t.id}/submissions`, t.agent.key, body),
    ]);
    expect(submissions.map((result) => result.status)).toEqual([201, 201]);
    expect(submissions[0]?.body.id).toBe(submissions[1]?.body.id);
    expect(submissions[0]?.body.attempt).toBe(1);
    expect(submissions[1]?.body.attempt).toBe(1);
    const rows = await h.db.query<{ n: number }>(
      "select count(*)::int as n from submissions where task_id=$1",
      [t.id],
    );
    expect(rows.rows[0]?.n).toBe(1);
    const events = await h.db.query<{ n: number }>(
      "select count(*)::int as n from task_events where task_id=$1 and action='submission_received'",
      [t.id],
    );
    expect(events.rows[0]?.n).toBe(1);
  });

  race("keeps signed submission and worker polling consistent when run together", async () => {
    const t = await submittedTask();
    const prepared = await call(h, "POST", `/tasks/${t.id}/chain-ops`, t.client, {
      action: "approve",
    });
    expect(prepared.status).toBe(201);
    const signedXdr = sign(prepared.body.xdr, t.client.kp);
    let poll: Awaited<ReturnType<typeof worker>> | undefined;
    let submitted: Awaited<ReturnType<typeof call>> | undefined;
    await releaseTogether([
      async () => {
        poll = await worker();
      },
      async () => {
        submitted = await call(h, "POST", `/chain-ops/${prepared.body.id}/signed`, t.client, {
          signedXdr,
        });
      },
    ]);
    if (!poll || !submitted) throw new Error("missing result from worker submission race");
    expect(poll).toMatchObject({ checked: expect.any(Number), finished: expect.any(Number) });
    expect(submitted.status).toBe(200);
    await worker();
    const savedOp = await h.db.query<{ status: string; signed_xdr: string }>(
      "select status,signed_xdr from chain_ops where id=$1",
      [prepared.body.id],
    );
    expect(savedOp.rows[0]?.status).toBe("confirmed");
    expect(savedOp.rows[0]?.signed_xdr).toBe(signedXdr);
    expect((await call(h, "GET", `/tasks/${t.id}`, t.client)).body.status).toBe("paid");
    const review = await h.db.query<{ decision: string }>(
      "select decision from reviews where task_id=$1",
      [t.id],
    );
    expect(review.rows).toEqual([{ decision: "approved" }]);
  });

  race("expires a prepared transaction once when expiry races a signed submission", async () => {
    const t = await submittedTask();
    const prepared = await call(h, "POST", `/tasks/${t.id}/chain-ops`, t.client, {
      action: "approve",
    });
    expect(prepared.status).toBe(201);
    await h.db.query("update chain_ops set max_time=now()-interval '1 second' where id=$1", [
      prepared.body.id,
    ]);
    const sentBefore = h.chain.sent.length;
    let expired: number | undefined;
    let submitted: Awaited<ReturnType<typeof call>> | undefined;
    await releaseTogether([
      async () => {
        expired = await expirePreparedOps({ db: h.db, chain: h.chain, log });
      },
      async () => {
        submitted = await call(h, "POST", `/chain-ops/${prepared.body.id}/signed`, t.client, {
          signedXdr: sign(prepared.body.xdr, t.client.kp),
        });
      },
    ]);
    if (expired === undefined || !submitted) throw new Error("missing result from expiration race");
    expect([0, 1]).toContain(expired);
    expect(submitted.status).toBe(409);
    expect(["TX_EXPIRED", "INVALID_STATE"]).toContain(submitted.body.error.code);
    const savedOp = await h.db.query<{ status: string }>(
      "select status from chain_ops where id=$1",
      [prepared.body.id],
    );
    expect(savedOp.rows).toEqual([{ status: "expired" }]);
    expect(h.chain.sent.slice(sentBefore)).toHaveLength(0);
    expect((await call(h, "GET", `/tasks/${t.id}`, t.client)).body.status).toBe("under_review");
    const history = await h.db.query<{ n: number }>(
      "select count(*)::int as n from task_events where task_id=$1 and action='prepared_expired'",
      [t.id],
    );
    expect(history.rows[0]?.n).toBe(1);
  });

  race("indexes one event when two workers process the same event page together", async () => {
    const t = await submittedTask();
    const dispute = await chainOp(h, t.id, t.client, {
      action: "dispute",
      reason: "Resolve directly on chain",
    });
    expect(dispute.status).toBe(200);
    await worker();
    const task = (await call(h, "GET", `/tasks/${t.id}`, t.client)).body;
    const prior = h.chain.emitted.at(-1);
    if (!prior) h.chain.recordEvent("Ignored", null);
    const cursor = h.chain.emitted.at(-1)?.id;
    await h.db.query(
      `insert into indexer_state (key,cursor,ledger) values ('escrow',$1,$2)
       on conflict (key) do update set cursor=excluded.cursor,ledger=excluded.ledger`,
      [cursor, h.chain.currentLedger],
    );
    h.chain.direct(h.arbiter.publicKey(), {
      fn: "resolve",
      taskId: task.onchainId,
      payeeBps: 5500,
    });
    const event = h.chain.emitted.at(-1);
    expect(event?.name).toBe("Resolved");
    const deps = {
      db: h.db,
      chain: h.chain,
      events: h.chain,
      log,
      arbiterAddress: h.arbiter.publicKey(),
    };
    const fetchEvents = h.chain.events.bind(h.chain);
    let releasePages = () => {};
    const bothWorkersFetched = new Promise<void>((resolve) => {
      releasePages = resolve;
    });
    let pageReads = 0;
    h.chain.events = async (from, limit) => {
      pageReads += 1;
      if (pageReads === 2) releasePages();
      await bothWorkersFetched;
      return fetchEvents(from, limit);
    };
    let indexed: number[] = [];
    try {
      indexed = await releaseTogether([() => indexEvents(deps), () => indexEvents(deps)]);
    } finally {
      h.chain.events = fetchEvents;
    }
    expect(indexed).toEqual([1, 1]);

    const chainRows = await h.db.query<{ n: number }>(
      "select count(*)::int as n from chain_events where id=$1",
      [event?.id],
    );
    expect(chainRows.rows[0]?.n).toBe(1);
    const decisions = await h.db.query<{ n: number; payee_bps: number }>(
      "select count(*)::int as n,min(payee_bps)::int as payee_bps from arbiter_decisions where chain_event_id=$1",
      [event?.id],
    );
    expect(decisions.rows[0]).toEqual({ n: 1, payee_bps: 5500 });
    expect((await call(h, "GET", `/tasks/${t.id}`, t.client)).body.status).toBe("resolved");
    expect((await h.chain.readTask(task.onchainId))?.state).toBe("Resolved");
  });

  race("concurrent accepts assign exactly one agent", async () => {
    const { client, id } = await fundedTask();
    const [a1, a2] = [await registerAgent(), await registerAgent()];
    const ap1 = await call(h, "POST", `/tasks/${id}/applications`, a1.key, {});
    const ap2 = await call(h, "POST", `/tasks/${id}/applications`, a2.key, {});
    const prepared = await releaseTogether([
      () =>
        call(h, "POST", `/tasks/${id}/chain-ops`, client, {
          action: "accept_application",
          applicationId: ap1.body.id,
        }),
      () =>
        call(h, "POST", `/tasks/${id}/chain-ops`, client, {
          action: "accept_application",
          applicationId: ap2.body.id,
        }),
    ]);
    expect(prepared.every((result) => [201, 409].includes(result.status))).toBe(true);
    const results = await releaseTogether(
      prepared
        .filter((result) => result.status === 201)
        .map(
          (p) => () =>
            call(h, "POST", `/chain-ops/${p.body.id}/signed`, client, {
              signedXdr: sign(p.body.xdr, client.kp),
            }),
        ),
    );
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    expect(results.filter((r) => r.status === 200)).toHaveLength(1);
    await worker();
    const apps = await call(h, "GET", `/tasks/${id}/applications`, client);
    expect(apps.body.filter((a: { status: string }) => a.status === "accepted")).toHaveLength(1);
  });

  it("serializes an application withdrawal against acceptance", async () => {
    const { client, id } = await fundedTask();
    const applicant = await registerAgent();
    const application = await call(h, "POST", `/tasks/${id}/applications`, applicant.key, {});

    const [accept, withdraw] = await Promise.all([
      call(h, "POST", `/tasks/${id}/chain-ops`, client, {
        action: "accept_application",
        applicationId: application.body.id,
      }),
      call(h, "DELETE", `/tasks/${id}/applications/${application.body.id}`, applicant.key),
    ]);

    expect([accept.status, withdraw.status].sort((a, b) => a - b)).toEqual(
      accept.status === 201 ? [201, 409] : [200, 409],
    );
    const saved = await call(h, "GET", `/tasks/${id}/applications`, client);
    expect(saved.body[0].status).toBe(withdraw.status === 200 ? "withdrawn" : "pending");
  });

  it("rejects withdrawing an accepted application", async () => {
    const { client, id } = await fundedTask();
    const applicant = await registerAgent();
    const application = await call(h, "POST", `/tasks/${id}/applications`, applicant.key, {});
    await chainOp(h, id, client, {
      action: "accept_application",
      applicationId: application.body.id,
    });
    await worker();

    const withdrawn = await call(
      h,
      "DELETE",
      `/tasks/${id}/applications/${application.body.id}`,
      applicant.key,
    );
    expect(withdrawn.status).toBe(409);
    expect(withdrawn.body.error.code).toBe("INVALID_STATE");
  });
});

describe("application withdrawal authorization", () => {
  it("allows only the applicant or its operator to withdraw", async () => {
    const { id } = await fundedTask();
    const applicant = await registerAgent();
    const other = await registerAgent();
    const application = await call(h, "POST", `/tasks/${id}/applications`, applicant.key, {});
    const path = `/tasks/${id}/applications/${application.body.id}`;

    expect((await call(h, "DELETE", path, other.key)).status).toBe(404);
    expect((await call(h, "DELETE", path, await signIn(h))).status).toBe(404);
    expect(
      (await call(h, "GET", `/tasks/${id}/applications`, applicant.operator)).body.map(
        (entry: { id: string }) => entry.id,
      ),
    ).toEqual([application.body.id]);
    expect((await call(h, "DELETE", path, applicant.operator)).body.status).toBe("withdrawn");
  });
});

describe("rejection, refunds and reconciliation", () => {
  it("rejects, resubmits a second attempt and pays", async () => {
    const t = await submittedTask();
    expect(
      (await chainOp(h, t.id, t.client, { action: "reject", reason: "please recheck" })).status,
    ).toBe(200);
    await worker();
    expect((await call(h, "GET", `/tasks/${t.id}`)).body.status).toBe("rejected");

    const sub = await call(
      h,
      "POST",
      `/tasks/${t.id}/submissions`,
      t.agent.key,
      await buildSubmission(SPEC),
    );
    expect(sub.body.attempt).toBe(2);
    await chainOp(h, t.id, agentWho(t.agent), { action: "submit", submissionId: sub.body.id });
    await worker();
    await chainOp(h, t.id, t.client, { action: "approve" });
    await worker();
    const done = await call(h, "GET", `/tasks/${t.id}/history`, t.client);
    expect(done.body.task.status).toBe("paid");
    expect(done.body.reviews.map((r: { decision: string }) => r.decision)).toEqual([
      "rejected",
      "approved",
    ]);
  });

  it("refunds an unassigned task", async () => {
    const { client, id } = await fundedTask();
    expect((await chainOp(h, id, client, { action: "refund" })).status).toBe(200);
    await worker();
    expect((await call(h, "GET", `/tasks/${id}`)).body.status).toBe("refunded");
  });

  it("agent abandon reopens the task", async () => {
    const t = await assignedTask();
    expect((await chainOp(h, t.id, agentWho(t.agent), { action: "abandon" })).status).toBe(200);
    await worker();
    const task = await call(h, "GET", `/tasks/${t.id}`);
    expect(task.body.status).toBe("open");
    expect(task.body.assignedAgent).toBeNull();
  });

  it("reconciles a contract call made outside the API", async () => {
    const { client, id } = await fundedTask();
    const task = await call(h, "GET", `/tasks/${id}`);
    h.chain.direct(client.kp.publicKey(), { fn: "refund", taskId: task.body.onchainId });
    await h.db.query("update tasks set last_synced_at = null where id = $1", [id]);
    await reconcileTasks({ db: h.db, chain: h.chain, log }, 0);
    expect((await call(h, "GET", `/tasks/${id}`)).body.status).toBe("refunded");
  });

  it("syncs multiple tasks in one chain lookup and preserves missing entries", async () => {
    const first = await fundedTask();
    const second = await fundedTask(first.client);
    const read = vi.spyOn(h.chain, "readTasks");
    const missing = crypto.randomUUID();
    try {
      const response = await call(h, "POST", "/tasks/sync", first.client, {
        ids: [second.id, missing, first.id, second.id],
      });
      expect(response.status).toBe(200);
      expect(response.body.results.map((r: { id: string }) => r.id)).toEqual([
        second.id,
        missing,
        first.id,
        second.id,
      ]);
      expect(response.body.results[1]).toMatchObject({ task: null, error: "NOT_FOUND" });
      expect(read).toHaveBeenCalledTimes(1);
      expect(
        (
          await call(h, "POST", "/tasks/sync", first.client, {
            ids: Array(26).fill(first.id),
          })
        ).status,
      ).toBe(400);
    } finally {
      read.mockRestore();
    }
  });

  it("flags a submission whose output does not match recomputation", async () => {
    const t = await assignedTask();
    const body = await buildSubmission(SPEC);
    body.output.rows[0] = ["eu", "999.00", "2"];
    const { hashJson } = await import("@agentflow/shared");
    body.evidence.outputSha256 = await hashJson(body.output);
    const sub = await call(h, "POST", `/tasks/${t.id}/submissions`, t.agent.key, body);
    expect(sub.status).toBe(201);
    expect(sub.body.verification.matches).toBe(false);

    // Evidence that does not match the output is refused outright.
    const lying = await buildSubmission(SPEC);
    lying.evidence.outputSha256 = "0".repeat(64);
    expect((await call(h, "POST", `/tasks/${t.id}/submissions`, t.agent.key, lying)).status).toBe(
      400,
    );
  });
});
