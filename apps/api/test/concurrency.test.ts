/**
 * Concurrency & race tests for competing API requests and worker jobs.
 *
 * Uses the real Postgres test database and FakeChain (no network calls) with a
 * barrier helper so competing requests execute concurrently across repeated
 * rounds. Asserts exact winner/loser counts, zero 500s or deadlocks, at-most-
 * once chain effects, consistent task/history/chain_ops/ledger state, and no
 * leftover open transactions or locks.
 */
import { Keypair } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { expirePreparedOps, indexEvents, pollSubmittedOps } from "../src/worker.ts";
import {
  assertNoStuckTransactionsOrLocks,
  raceBarrier,
  repeatRace,
} from "./concurrency-helpers.ts";
import {
  buildSubmission,
  call,
  chainOp,
  type Harness,
  SPEC,
  setup,
  sign,
  signIn,
  taskBody,
  type Who,
} from "./helpers.ts";
import { resetState } from "./worker-helpers.ts";

const makeLog = () => ({ info() {}, warn() {}, error() {} });

interface AgentActor {
  id: string;
  token: string;
  kp: Keypair;
}

async function registerAgent(h: Harness, operator: Who, name: string): Promise<AgentActor> {
  const kp = Keypair.random();
  const res = await call(h, "POST", "/agents", operator, {
    name,
    description: `${name} test agent`,
    payoutAddress: kp.publicKey(),
    capabilities: [{ taskType: "csv-aggregate", maxRows: 100 }],
  });
  expect(res.status).toBe(201);
  return { id: res.body.id as string, token: res.body.apiKey as string, kp };
}

async function createAndFundTask(
  h: Harness,
  client: Who,
): Promise<{ id: string; onchainId: string }> {
  const created = await call(h, "POST", "/tasks", client, taskBody());
  expect(created.status).toBe(201);
  const id = created.body.id as string;
  const onchainId = created.body.onchainId as string;

  const submitted = await chainOp(h, id, client, { action: "fund" });
  expect(submitted.status).toBe(200);
  const poll = await pollSubmittedOps({ db: h.db, chain: h.chain, log: makeLog() });
  expect(poll.finished).toBe(1);
  return { id, onchainId };
}

async function setupUnderReviewTask(h: Harness): Promise<{
  taskId: string;
  onchainId: string;
  client: Who;
  agent: AgentActor;
  arbiter: Who;
}> {
  const client = await signIn(h);
  const operator = await signIn(h);
  const arbiter = await signIn(h, h.arbiter);
  const agent = await registerAgent(h, operator, `agent-${crypto.randomUUID().slice(0, 8)}`);
  const { id: taskId, onchainId } = await createAndFundTask(h, client);

  const applied = await call(h, "POST", `/tasks/${taskId}/applications`, agent.token, {
    message: "ready",
  });
  expect(applied.status).toBe(201);

  const accepted = await chainOp(h, taskId, client, {
    action: "accept_application",
    applicationId: applied.body.id,
  });
  expect(accepted.status).toBe(200);
  await pollSubmittedOps({ db: h.db, chain: h.chain, log: makeLog() });

  const started = await call(h, "POST", `/tasks/${taskId}/start`, agent.token);
  expect(started.status).toBe(200);

  const sub = await call(
    h,
    "POST",
    `/tasks/${taskId}/submissions`,
    agent.token,
    await buildSubmission(SPEC),
  );
  expect(sub.status).toBe(201);

  const submitted = await chainOp(h, taskId, agent, {
    action: "submit",
    submissionId: sub.body.id,
  });
  expect(submitted.status).toBe(200);
  await pollSubmittedOps({ db: h.db, chain: h.chain, log: makeLog() });

  const task = await call(h, "GET", `/tasks/${taskId}`, client);
  expect(task.body.status).toBe("under_review");
  return { taskId, onchainId, client, agent, arbiter };
}

let h: Harness;

beforeAll(async () => {
  h = await setup();
});

afterAll(async () => {
  await assertNoStuckTransactionsOrLocks(h.db);
  await h.close();
});

beforeEach(async () => {
  await resetState(h);
});

describe("API concurrency and race invariants", () => {
  it("handles two agents applying to the same task and duplicate concurrent applies from one agent", async () => {
    await repeatRace(4, async (round) => {
      await resetState(h);
      const client = await signIn(h);
      const op1 = await signIn(h);
      const op2 = await signIn(h);
      const a1 = await registerAgent(h, op1, `a1-${round}`);
      const a2 = await registerAgent(h, op2, `a2-${round}`);
      const { id: taskId } = await createAndFundTask(h, client);

      // Two distinct agents apply concurrently -> both succeed, 2 rows, zero 500s.
      const distinctResults = await raceBarrier([
        () => call(h, "POST", `/tasks/${taskId}/applications`, a1.token, { message: "a1" }),
        () => call(h, "POST", `/tasks/${taskId}/applications`, a2.token, { message: "a2" }),
      ]);
      expect(distinctResults.map((r) => r.status)).toEqual([201, 201]);

      // Same agent sends 3 concurrent duplicate applications -> all 201 with same id, still 2 rows total.
      const dupResults = await raceBarrier([
        () => call(h, "POST", `/tasks/${taskId}/applications`, a1.token, { message: "a1-retry-1" }),
        () => call(h, "POST", `/tasks/${taskId}/applications`, a1.token, { message: "a1-retry-2" }),
        () => call(h, "POST", `/tasks/${taskId}/applications`, a1.token, { message: "a1-retry-3" }),
      ]);
      expect(dupResults.every((r) => r.status === 201)).toBe(true);
      const ids = new Set(dupResults.map((r) => r.body.id));
      expect(ids.size).toBe(1);
      expect(dupResults[0]?.body.id).toBe(distinctResults[0]?.body.id);

      const { rows } = await h.db.query("select id from applications where task_id = $1", [taskId]);
      expect(rows).toHaveLength(2);
    });
    await assertNoStuckTransactionsOrLocks(h.db);
  });

  it("allows at most one winner when two accept requests race for the same or competing applications", async () => {
    await repeatRace(4, async (round) => {
      await resetState(h);
      const client = await signIn(h);
      const op1 = await signIn(h);
      const op2 = await signIn(h);
      const a1 = await registerAgent(h, op1, `acc1-${round}`);
      const a2 = await registerAgent(h, op2, `acc2-${round}`);
      const { id: taskId, onchainId } = await createAndFundTask(h, client);

      const app1 = await call(h, "POST", `/tasks/${taskId}/applications`, a1.token, {
        message: "1",
      });
      const app2 = await call(h, "POST", `/tasks/${taskId}/applications`, a2.token, {
        message: "2",
      });

      // Prepare two competing accept_application ops sequentially, then submit signed concurrently
      // (plus race same-application prepares concurrently).
      const samePrep = await raceBarrier([
        () =>
          call(h, "POST", `/tasks/${taskId}/chain-ops`, client, {
            action: "accept_application",
            applicationId: app1.body.id,
          }),
        () =>
          call(h, "POST", `/tasks/${taskId}/chain-ops`, client, {
            action: "accept_application",
            applicationId: app1.body.id,
          }),
      ]);
      expect(samePrep.every((r) => r.status === 201)).toBe(true);
      expect(samePrep[0]?.body.id).toBe(samePrep[1]?.body.id);

      // Prepare a second op for app2 (supersedes op1 in DB, or race submits directly on two prepared ops).
      const prepA = await call(h, "POST", `/tasks/${taskId}/chain-ops`, client, {
        action: "accept_application",
        applicationId: app1.body.id,
      });
      const signedA = sign(prepA.body.xdr, client.kp);

      const raceAccepts = await raceBarrier([
        () => call(h, "POST", `/chain-ops/${prepA.body.id}/signed`, client, { signedXdr: signedA }),
        () =>
          chainOp(h, taskId, client, {
            action: "accept_application",
            applicationId: app2.body.id,
          }),
      ]);

      expect(raceAccepts.every((r) => r.status !== 500)).toBe(true);
      const winners = raceAccepts.filter((r) => r.status === 200);
      const losers = raceAccepts.filter((r) => r.status === 409);
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);

      await pollSubmittedOps({ db: h.db, chain: h.chain, log: makeLog() });

      const { rows: acceptedApps } = await h.db.query(
        "select id from applications where task_id = $1 and status = 'accepted'",
        [taskId],
      );
      expect(acceptedApps).toHaveLength(1);

      const { rows: confirmedOps } = await h.db.query(
        "select id from chain_ops where task_id = $1 and action = 'accept_application' and status = 'confirmed'",
        [taskId],
      );
      expect(confirmedOps).toHaveLength(1);

      const onchain = await h.chain.readTask(onchainId);
      expect(onchain?.state).toBe("Assigned");
    });
    await assertNoStuckTransactionsOrLocks(h.db);
  });

  it("serializes approve racing reject so exactly one wins with zero 500s and consistent ledger state", async () => {
    await repeatRace(4, async () => {
      await resetState(h);
      const { taskId, onchainId, client } = await setupUnderReviewTask(h);

      const results = await raceBarrier([
        () => chainOp(h, taskId, client, { action: "approve" }),
        () => chainOp(h, taskId, client, { action: "reject", reason: "needs fix" }),
      ]);

      expect(results.every((r) => r.status !== 500)).toBe(true);
      const winners = results.filter((r) => r.status === 200);
      const losers = results.filter((r) => r.status === 409);
      expect(winners).toHaveLength(1);
      expect(losers).toHaveLength(1);

      await pollSubmittedOps({ db: h.db, chain: h.chain, log: makeLog() });

      const { rows: reviews } = await h.db.query(
        "select decision from reviews where task_id = $1",
        [taskId],
      );
      expect(reviews).toHaveLength(1);

      const task = await call(h, "GET", `/tasks/${taskId}`, client);
      const onchain = await h.chain.readTask(onchainId);
      if (reviews[0]?.decision === "approved") {
        expect(task.body.status).toBe("paid");
        expect(onchain?.state).toBe("Released");
      } else {
        expect(task.body.status).toBe("rejected");
        expect(onchain?.state).toBe("Assigned");
        expect(onchain?.rejections).toBe(1);
      }
    });
    await assertNoStuckTransactionsOrLocks(h.db);
  });

  it("serializes approve racing dispute so exactly one wins with consistent DB and ledger", async () => {
    await repeatRace(4, async () => {
      await resetState(h);
      const { taskId, onchainId, client, agent } = await setupUnderReviewTask(h);

      const results = await raceBarrier([
        () => chainOp(h, taskId, client, { action: "approve" }),
        () => chainOp(h, taskId, agent, { action: "dispute", reason: "disagree" }),
      ]);

      expect(results.every((r) => r.status !== 500)).toBe(true);
      expect(results.filter((r) => r.status === 200)).toHaveLength(1);
      expect(results.filter((r) => r.status === 409)).toHaveLength(1);

      await pollSubmittedOps({ db: h.db, chain: h.chain, log: makeLog() });

      const task = await call(h, "GET", `/tasks/${taskId}`, client);
      const onchain = await h.chain.readTask(onchainId);
      const { rows: disputes } = await h.db.query("select id from disputes where task_id = $1", [
        taskId,
      ]);
      if (task.body.status === "paid") {
        expect(onchain?.state).toBe("Released");
        expect(disputes).toHaveLength(0);
      } else {
        expect(task.body.status).toBe("disputed");
        expect(onchain?.state).toBe("Disputed");
        expect(disputes).toHaveLength(1);
      }
    });
    await assertNoStuckTransactionsOrLocks(h.db);
  });

  it("serializes two competing dispute requests (client vs agent) so only one dispute is recorded", async () => {
    await repeatRace(4, async () => {
      await resetState(h);
      const { taskId, onchainId, client, agent } = await setupUnderReviewTask(h);

      const results = await raceBarrier([
        () => chainOp(h, taskId, client, { action: "dispute", reason: "client dispute" }),
        () => chainOp(h, taskId, agent, { action: "dispute", reason: "agent dispute" }),
      ]);

      expect(results.every((r) => r.status !== 500)).toBe(true);
      expect(results.filter((r) => r.status === 200)).toHaveLength(1);
      expect(results.filter((r) => r.status === 409)).toHaveLength(1);

      await pollSubmittedOps({ db: h.db, chain: h.chain, log: makeLog() });

      const { rows: disputes } = await h.db.query("select id from disputes where task_id = $1", [
        taskId,
      ]);
      expect(disputes).toHaveLength(1);
      const onchain = await h.chain.readTask(onchainId);
      expect(onchain?.state).toBe("Disputed");
    });
    await assertNoStuckTransactionsOrLocks(h.db);
  });

  it("serializes two competing resolve requests so only one resolution applies on-chain and in DB", async () => {
    await repeatRace(4, async () => {
      await resetState(h);
      const { taskId, onchainId, client, arbiter } = await setupUnderReviewTask(h);

      const disputed = await chainOp(h, taskId, client, {
        action: "dispute",
        reason: "open dispute",
      });
      expect(disputed.status).toBe(200);
      await pollSubmittedOps({ db: h.db, chain: h.chain, log: makeLog() });

      const results = await raceBarrier([
        () =>
          chainOp(h, taskId, arbiter, {
            action: "resolve",
            payeeBps: 7000,
            reason: "split 70/30",
          }),
        () =>
          chainOp(h, taskId, arbiter, {
            action: "resolve",
            payeeBps: 3000,
            reason: "split 30/70",
          }),
      ]);

      expect(results.every((r) => r.status !== 500)).toBe(true);
      expect(results.filter((r) => r.status === 200)).toHaveLength(1);
      expect(results.filter((r) => r.status === 409)).toHaveLength(1);

      await pollSubmittedOps({ db: h.db, chain: h.chain, log: makeLog() });

      const { rows: confirmed } = await h.db.query(
        "select id from chain_ops where task_id = $1 and action = 'resolve' and status = 'confirmed'",
        [taskId],
      );
      expect(confirmed).toHaveLength(1);

      const onchain = await h.chain.readTask(onchainId);
      expect(onchain?.state).toBe("Resolved");
    });
    await assertNoStuckTransactionsOrLocks(h.db);
  });

  it("returns the same prepared chain_op when two prepares for the same action race", async () => {
    await repeatRace(5, async () => {
      await resetState(h);
      const client = await signIn(h);
      const created = await call(h, "POST", "/tasks", client, taskBody());
      const taskId = created.body.id as string;

      const results = await raceBarrier([
        () => call(h, "POST", `/tasks/${taskId}/chain-ops`, client, { action: "fund" }),
        () => call(h, "POST", `/tasks/${taskId}/chain-ops`, client, { action: "fund" }),
        () => call(h, "POST", `/tasks/${taskId}/chain-ops`, client, { action: "fund" }),
      ]);

      expect(results.every((r) => r.status === 201)).toBe(true);
      const ids = new Set(results.map((r) => r.body.id));
      expect(ids.size).toBe(1);

      const { rows } = await h.db.query(
        "select id from chain_ops where task_id = $1 and status = 'prepared'",
        [taskId],
      );
      expect(rows).toHaveLength(1);
    });
    await assertNoStuckTransactionsOrLocks(h.db);
  });

  it("returns the first submission without 500 or superseding when the same idempotencyKey is sent concurrently", async () => {
    await repeatRace(5, async (round) => {
      await resetState(h);
      const client = await signIn(h);
      const operator = await signIn(h);
      const agent = await registerAgent(h, operator, `idem-${round}`);
      const { id: taskId } = await createAndFundTask(h, client);

      const applied = await call(h, "POST", `/tasks/${taskId}/applications`, agent.token, {
        message: "go",
      });
      await chainOp(h, taskId, client, {
        action: "accept_application",
        applicationId: applied.body.id,
      });
      await pollSubmittedOps({ db: h.db, chain: h.chain, log: makeLog() });
      await call(h, "POST", `/tasks/${taskId}/start`, agent.token);

      const sharedKey = `same-idem-key-${round}`;
      const body1 = await buildSubmission(SPEC, sharedKey);
      const body2 = await buildSubmission(SPEC, sharedKey);
      const body3 = await buildSubmission(SPEC, sharedKey);

      const results = await raceBarrier([
        () => call(h, "POST", `/tasks/${taskId}/submissions`, agent.token, body1),
        () => call(h, "POST", `/tasks/${taskId}/submissions`, agent.token, body2),
        () => call(h, "POST", `/tasks/${taskId}/submissions`, agent.token, body3),
      ]);

      expect(results.every((r) => r.status === 201)).toBe(true);
      const ids = new Set(results.map((r) => r.body.id));
      expect(ids.size).toBe(1);

      const { rows } = await h.db.query<{ id: string; status: string; attempt: number }>(
        "select id, status, attempt from submissions where task_id = $1",
        [taskId],
      );
      expect(rows).toHaveLength(1);
      expect(rows[0]?.status).toBe("pending_chain");
      expect(rows[0]?.attempt).toBe(1);
    });
    await assertNoStuckTransactionsOrLocks(h.db);
  });

  it("keeps state consistent when worker poll, signed submission, and prepare race on the same task", async () => {
    await repeatRace(5, async () => {
      await resetState(h);
      const client = await signIn(h);
      const created = await call(h, "POST", "/tasks", client, taskBody());
      const taskId = created.body.id as string;
      const onchainId = created.body.onchainId as string;

      const prep = await call(h, "POST", `/tasks/${taskId}/chain-ops`, client, { action: "fund" });
      expect(prep.status).toBe(201);
      const signedXdr = sign(prep.body.xdr, client.kp);

      // Race submitSigned, a duplicate submitSigned, a worker poll, and a competing prepareOp simultaneously.
      const [sub1, sub2, pollRes, prepRace] = await raceBarrier([
        () => call(h, "POST", `/chain-ops/${prep.body.id}/signed`, client, { signedXdr }),
        () => call(h, "POST", `/chain-ops/${prep.body.id}/signed`, client, { signedXdr }),
        () => pollSubmittedOps({ db: h.db, chain: h.chain, log: makeLog() }),
        () => call(h, "POST", `/tasks/${taskId}/chain-ops`, client, { action: "fund" }),
      ]);

      expect(sub1.status).toBe(200);
      expect(sub2.status).toBe(200);
      expect(pollRes.checked).toBeGreaterThanOrEqual(0);
      // Competing prepare either reused the prepared op (201), got TX_IN_FLIGHT (409),
      // or got INVALID_STATE (409) once confirmed — never 500 or deadlock.
      expect([201, 409]).toContain(prepRace.status);

      await pollSubmittedOps({ db: h.db, chain: h.chain, log: makeLog() });

      const task = await call(h, "GET", `/tasks/${taskId}`, client);
      expect(task.body.status).toBe("open");
      const onchain = await h.chain.readTask(onchainId);
      expect(onchain?.state).toBe("Funded");

      const { rows: confirmed } = await h.db.query(
        "select id from chain_ops where task_id = $1 and action = 'fund' and status = 'confirmed'",
        [taskId],
      );
      expect(confirmed).toHaveLength(1);
    });
    await assertNoStuckTransactionsOrLocks(h.db);
  });

  it("handles expirePreparedOps racing submitSigned cleanly without 500 or partial state", async () => {
    await repeatRace(5, async () => {
      await resetState(h);
      const client = await signIn(h);
      const created = await call(h, "POST", "/tasks", client, taskBody());
      const taskId = created.body.id as string;

      const prep = await call(h, "POST", `/tasks/${taskId}/chain-ops`, client, { action: "fund" });
      expect(prep.status).toBe(201);
      const signedXdr = sign(prep.body.xdr, client.kp);

      // Push max_time just into the past so expirePreparedOps and submitSigned both target it.
      await h.db.query(
        "update chain_ops set max_time = now() - interval '1 second' where id = $1",
        [prep.body.id],
      );

      const [expiredCount, submitRes] = await raceBarrier([
        () => expirePreparedOps({ db: h.db, chain: h.chain, log: makeLog() }),
        () => call(h, "POST", `/chain-ops/${prep.body.id}/signed`, client, { signedXdr }),
      ]);

      expect(submitRes.status).toBe(409);
      expect(["TX_EXPIRED", "INVALID_STATE"]).toContain(submitRes.body.error?.code);
      expect(expiredCount).toBeGreaterThanOrEqual(0);

      const { rows } = await h.db.query<{ status: string }>(
        "select status from chain_ops where id = $1",
        [prep.body.id],
      );
      expect(rows[0]?.status).toBe("expired");
    });
    await assertNoStuckTransactionsOrLocks(h.db);
  });

  it("handles two workers indexing the same events concurrently without duplicates or deadlocks", async () => {
    await repeatRace(4, async () => {
      await resetState(h);
      const { taskId, onchainId, client, arbiter } = await setupUnderReviewTask(h);

      const disputed = await chainOp(h, taskId, client, {
        action: "dispute",
        reason: "indexer race",
      });
      expect(disputed.status).toBe(200);
      await pollSubmittedOps({ db: h.db, chain: h.chain, log: makeLog() });

      const resolved = await chainOp(h, taskId, arbiter, {
        action: "resolve",
        payeeBps: 5000,
        reason: "even split",
      });
      expect(resolved.status).toBe(200);
      await pollSubmittedOps({ db: h.db, chain: h.chain, log: makeLog() });

      const workerDeps = () => ({
        db: h.db,
        chain: h.chain,
        events: h.chain,
        log: makeLog(),
        arbiterAddress: h.arbiter.publicKey(),
      });

      const counts = await raceBarrier([
        () => indexEvents(workerDeps()),
        () => indexEvents(workerDeps()),
        () => indexEvents(workerDeps()),
      ]);

      expect(counts.every((c) => typeof c === "number" && c >= 0)).toBe(true);

      const { rows: decisions } = await h.db.query(
        "select chain_event_id from arbiter_decisions where onchain_task_id = $1",
        [onchainId],
      );
      expect(decisions).toHaveLength(1);

      const { rows: events } = await h.db.query(
        "select id from chain_events where onchain_task_id = $1",
        [onchainId],
      );
      expect(events.length).toBeGreaterThan(0);

      const { rows: state } = await h.db.query<{ ledger: number }>(
        "select ledger from indexer_state where key = 'escrow'",
      );
      expect(state).toHaveLength(1);
    });
    await assertNoStuckTransactionsOrLocks(h.db);
  });
});

describe("regression tests for races found", () => {
  it("regression: prepareOp racing submitSigned on the same task never deadlocks (canonical tasks -> chain_ops lock order)", async () => {
    const { taskId, client } = await setupUnderReviewTask(h);
    const prepApprove = await call(h, "POST", `/tasks/${taskId}/chain-ops`, client, {
      action: "approve",
    });
    expect(prepApprove.status).toBe(201);
    const signedApprove = sign(prepApprove.body.xdr, client.kp);

    const [submitRes, prepareRejectRes] = await raceBarrier([
      () =>
        call(h, "POST", `/chain-ops/${prepApprove.body.id}/signed`, client, {
          signedXdr: signedApprove,
        }),
      () =>
        call(h, "POST", `/tasks/${taskId}/chain-ops`, client, {
          action: "reject",
          reason: "competing prepare",
        }),
    ]);

    expect(submitRes.status).not.toBe(500);
    expect(prepareRejectRes.status).not.toBe(500);
    // Either submit won (200) and prepare saw TX_IN_FLIGHT (409), or prepare
    // superseded the prepared op (201) and submit saw INVALID_STATE (409).
    expect(
      (submitRes.status === 200 && prepareRejectRes.status === 409) ||
        (prepareRejectRes.status === 201 && submitRes.status === 409),
    ).toBe(true);
    await assertNoStuckTransactionsOrLocks(h.db);
  });

  it("regression: concurrent identical submitSigned calls broadcast chain.send at most once", async () => {
    const client = await signIn(h);
    const created = await call(h, "POST", "/tasks", client, taskBody());
    const taskId = created.body.id as string;
    const prep = await call(h, "POST", `/tasks/${taskId}/chain-ops`, client, { action: "fund" });
    const signedXdr = sign(prep.body.xdr, client.kp);

    h.chain.sent.length = 0;
    const results = await raceBarrier([
      () => call(h, "POST", `/chain-ops/${prep.body.id}/signed`, client, { signedXdr }),
      () => call(h, "POST", `/chain-ops/${prep.body.id}/signed`, client, { signedXdr }),
      () => call(h, "POST", `/chain-ops/${prep.body.id}/signed`, client, { signedXdr }),
    ]);

    expect(results.every((r) => r.status === 200)).toBe(true);
    expect(h.chain.sent.filter((hash) => hash === prep.body.txHash)).toHaveLength(1);
    await assertNoStuckTransactionsOrLocks(h.db);
  });

  it("regression: concurrent createSubmission reusing an idempotencyKey across two tasks returns 201 + 409 IDEMPOTENCY_KEY_REUSED", async () => {
    const client = await signIn(h);
    const operator = await signIn(h);
    const agent = await registerAgent(h, operator, "cross-task-idem");

    const setupAssigned = async () => {
      const { id: taskId } = await createAndFundTask(h, client);
      const applied = await call(h, "POST", `/tasks/${taskId}/applications`, agent.token, {
        message: "go",
      });
      await chainOp(h, taskId, client, {
        action: "accept_application",
        applicationId: applied.body.id,
      });
      await pollSubmittedOps({ db: h.db, chain: h.chain, log: makeLog() });
      await call(h, "POST", `/tasks/${taskId}/start`, agent.token);
      return taskId;
    };

    const taskA = await setupAssigned();
    const taskB = await setupAssigned();
    const sharedKey = "cross-task-shared-idem-key";
    const subA = await buildSubmission(SPEC, sharedKey);
    const subB = await buildSubmission(SPEC, sharedKey);

    const results = await raceBarrier([
      () => call(h, "POST", `/tasks/${taskA}/submissions`, agent.token, subA),
      () => call(h, "POST", `/tasks/${taskB}/submissions`, agent.token, subB),
    ]);

    expect(results.every((r) => r.status !== 500)).toBe(true);
    expect(results.filter((r) => r.status === 201)).toHaveLength(1);
    const conflictRes = results.find((r) => r.status === 409);
    expect(conflictRes?.body.error?.code).toBe("IDEMPOTENCY_KEY_REUSED");
    await assertNoStuckTransactionsOrLocks(h.db);
  });
});
