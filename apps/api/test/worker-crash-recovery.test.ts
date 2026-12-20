/**
 * Crash-recovery and failure-injection tests for the worker.
 *
 * A "crash" is a fault injected at one boundary — after prepare, after
 * signing, after chain success but before the DB update, after the DB update
 * but before event indexing, during reconciliation, during an event page
 * write — and a "restart" is running the worker again with the fault gone.
 * After restart the worker must reach the same chain-consistent state: no
 * payout applied twice, no submitted operation lost, and no operation final
 * without a network answer.
 *
 * Real Postgres test database + existing fake chain; no network calls.
 */
import { Keypair } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  expirePreparedOps,
  indexEvents,
  pollSubmittedOps,
  reconcileTasks,
  startWorker,
} from "../src/worker.ts";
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
} from "./helpers.ts";
import {
  CapturingLog,
  chainEvent,
  countRows,
  deps,
  eventPage,
  FakeEvents,
  FaultyDb,
  FlakyChain,
  getOp,
  getTaskStatus,
  resetState,
  reviewCount,
  seedOp,
  seedTask,
  taskEventCount,
  waitFor,
} from "./worker-helpers.ts";

let h: Harness;
let log: CapturingLog;

beforeAll(async () => {
  h = await setup();
});
afterAll(async () => {
  await h?.close();
});
beforeEach(() => {
  log = new CapturingLog();
});

/** Builds a real under_review task through the API (fund/assign/submit). */
async function apiSubmittedTask() {
  const client = await signIn(h);
  const created = await call(h, "POST", "/tasks", client, taskBody());
  const id = created.body.id as string;
  await chainOp(h, id, client, { action: "fund" });
  await pollSubmittedOps(deps(h, log));

  const operator = await signIn(h);
  const payout = Keypair.random();
  const agent = await call(h, "POST", "/agents", operator, {
    name: `agent-${crypto.randomUUID().slice(0, 8)}`,
    payoutAddress: payout.publicKey(),
    capabilities: [{ taskType: "csv-aggregate" }],
  });
  const app = await call(h, "POST", `/tasks/${id}/applications`, agent.body.apiKey, {
    message: "I can do this",
  });
  await chainOp(h, id, client, { action: "accept_application", applicationId: app.body.id });
  await pollSubmittedOps(deps(h, log));

  const sub = await call(
    h,
    "POST",
    `/tasks/${id}/submissions`,
    agent.body.apiKey,
    await buildSubmission(SPEC),
  );
  await chainOp(
    h,
    id,
    { token: agent.body.apiKey, kp: payout },
    {
      action: "submit",
      submissionId: sub.body.id,
    },
  );
  await pollSubmittedOps(deps(h, log));
  expect(await getTaskStatus(h, id)).toBe("under_review");
  return { client, id };
}

describe("crash boundaries through the API", () => {
  it("survives a crash after prepare and after signing; invalid XDR changes nothing", async () => {
    const { client, id } = await apiSubmittedTask();

    // Prepare, then "crash": a worker restart must not lose or finalise it.
    const prep = await call(h, "POST", `/tasks/${id}/chain-ops`, client, { action: "approve" });
    expect(prep.status).toBe(201);
    await pollSubmittedOps(deps(h, log));
    expect(await expirePreparedOps(deps(h, log))).toBe(0); // not yet past max time
    expect((await getOp(h, prep.body.id)).status).toBe("prepared");
    expect(await getTaskStatus(h, id)).toBe("under_review");

    // Invalid signed XDR (garbage, then a valid tx from the wrong signer):
    // rejected, op stays prepared with no error recorded, nothing is sent.
    const sentBefore = h.chain.sent.length;
    const garbage = await call(h, "POST", `/chain-ops/${prep.body.id}/signed`, client, {
      signedXdr: "not-an-xdr",
    });
    expect(garbage.status).toBe(400);
    const wrongSigner = await call(h, "POST", `/chain-ops/${prep.body.id}/signed`, client, {
      signedXdr: sign(prep.body.xdr, Keypair.random()),
    });
    expect(wrongSigner.status).toBe(400);
    const afterInvalid = await getOp(h, prep.body.id);
    expect(afterInvalid.status).toBe("prepared");
    expect(afterInvalid.error).toBeNull();
    expect(h.chain.sent).toHaveLength(sentBefore);
    expect(await getTaskStatus(h, id)).toBe("under_review");

    // Sign correctly but crash at the send: the DB commit stands, the send
    // outcome is recorded as ambiguous, and nothing becomes final.
    const realSend = h.chain.send.bind(h.chain);
    h.chain.send = async () => {
      throw new Error("process died during send");
    };
    let sent: Awaited<ReturnType<typeof call>>;
    try {
      sent = await call(h, "POST", `/chain-ops/${prep.body.id}/signed`, client, {
        signedXdr: sign(prep.body.xdr, client.kp),
      });
    } finally {
      h.chain.send = realSend;
    }
    expect(sent.body.status).toBe("submitted");
    const crashed = await getOp(h, prep.body.id);
    expect(crashed.status).toBe("submitted");
    expect(crashed.error).toContain("send: UNKNOWN");
    expect(crashed.finished_at).toBeNull();
    expect(await getTaskStatus(h, id)).toBe("approved"); // pending, not paid
    expect(await reviewCount(h, id)).toBe(0);

    // Restart: the worker resends the stored signed tx, the network includes
    // it, and the next poll confirms — paid exactly once, error cleared.
    await pollSubmittedOps(deps(h, log));
    expect((await getOp(h, prep.body.id)).status).toBe("submitted"); // no answer yet
    await pollSubmittedOps(deps(h, log));
    const done = await getOp(h, prep.body.id);
    expect(done.status).toBe("confirmed");
    expect(done.error).toBeNull();
    expect(done.ledger).not.toBeNull();
    expect(await getTaskStatus(h, id)).toBe("paid");
    expect(await reviewCount(h, id)).toBe(1);
    expect(await taskEventCount(h, id, "approve_confirmed")).toBe(1);
  });
});

describe("crash boundaries with seeded chain-consistent state", () => {
  beforeEach(async () => {
    await resetState(h);
  });

  it("expires a prepared op nobody signed after a restart, and only once", async () => {
    const t = await seedTask(h);
    const op = await seedOp(h, t, {
      status: "prepared",
      signedXdr: null,
      maxTime: new Date(Date.now() - 1_000),
    });
    const submitted = await seedTask(h, { status: "approved" });
    const inFlight = await seedOp(h, submitted, { maxTime: new Date(Date.now() - 1_000) });

    expect(await expirePreparedOps(deps(h, log))).toBe(1);
    const expired = await getOp(h, op.opId);
    expect(expired.status).toBe("expired");
    expect(expired.finished_at).not.toBeNull();
    expect(await getTaskStatus(h, t.taskId)).toBe("under_review"); // never moved
    // A submitted op past its bounds is the poller's job, not the expirer.
    expect((await getOp(h, inFlight.opId)).status).toBe("submitted");
    // Restarting and expiring again is a no-op.
    expect(await expirePreparedOps(deps(h, log))).toBe(0);
  });

  it("recovers when the DB write fails after chain success, paying exactly once", async () => {
    const t = await seedTask(h, { status: "approved", chainState: "Released" });
    const op = await seedOp(h, t);
    const chain = new FlakyChain(h.chain);
    chain.outcomeQueue = [{ status: "success", ledger: 42 }];
    const faulty = new FaultyDb(h.db, (sql) => sql.includes("update chain_ops set status"));

    // Crash inside finishOp's transaction: everything rolls back.
    const crashed = await pollSubmittedOps(deps(h, log, { db: faulty.asDb(), chain }));
    expect(crashed).toEqual({ checked: 1, finished: 0 });
    expect(log.find("poll failed")).toHaveLength(1);
    expect(log.find("poll failed")[0]?.obj.opId).toBe(op.opId);
    const afterCrash = await getOp(h, op.opId);
    expect(afterCrash.status).toBe("submitted"); // not lost, not final
    expect(afterCrash.ledger).toBeNull();
    expect(await getTaskStatus(h, t.taskId)).toBe("approved");
    expect(await reviewCount(h, t.taskId)).toBe(0);

    // Restart with a healthy DB: same op confirms, payout applied once.
    chain.outcomeQueue = [{ status: "success", ledger: 42 }];
    const restarted = await pollSubmittedOps(deps(h, log, { chain }));
    expect(restarted).toEqual({ checked: 1, finished: 1 });
    const done = await getOp(h, op.opId);
    expect(done.status).toBe("confirmed");
    expect(done.ledger).toBe(42);
    expect(done.error).toBeNull();
    expect(await getTaskStatus(h, t.taskId)).toBe("paid");
    expect(await reviewCount(h, t.taskId)).toBe(1);
    expect(await taskEventCount(h, t.taskId, "approve_confirmed")).toBe(1);

    // Further restarts change nothing.
    await pollSubmittedOps(deps(h, log, { chain }));
    await reconcileTasks(deps(h, log, { chain }), 0);
    expect(await reviewCount(h, t.taskId)).toBe(1);
    expect(await taskEventCount(h, t.taskId, "approve_confirmed")).toBe(1);
    expect(await getTaskStatus(h, t.taskId)).toBe("paid");
  });

  it("one op's DB failure does not block polling the others", async () => {
    const a = await seedTask(h, { status: "approved", chainState: "Released" });
    const opA = await seedOp(h, a);
    const b = await seedTask(h, { status: "approved", chainState: "Released" });
    const opB = await seedOp(h, b);
    const chain = new FlakyChain(h.chain);
    chain.outcomeQueue = [
      { status: "success", ledger: 1 },
      { status: "success", ledger: 2 },
    ];
    // Only the first finishOp write crashes.
    const faulty = new FaultyDb(h.db, (sql) => sql.includes("update chain_ops set status"), 1);

    const result = await pollSubmittedOps(deps(h, log, { db: faulty.asDb(), chain }));
    expect(result.checked).toBe(2);
    expect(result.finished).toBe(1);
    expect(log.find("poll failed")).toHaveLength(1);
    expect((await getOp(h, opA.opId)).status).toBe("submitted");
    expect((await getOp(h, opB.opId)).status).toBe("confirmed");
    expect(await getTaskStatus(h, b.taskId)).toBe("paid");

    // Next pass finishes the survivor.
    chain.outcomeQueue = [{ status: "success", ledger: 1 }];
    await pollSubmittedOps(deps(h, log, { chain }));
    expect((await getOp(h, opA.opId)).status).toBe("confirmed");
    expect(await getTaskStatus(h, a.taskId)).toBe("paid");
    expect(await reviewCount(h, a.taskId)).toBe(1);
  });

  it("recovers when sync crashes after the confirm commit, via reconciliation", async () => {
    const t = await seedTask(h, { status: "approved", chainState: "Released" });
    const op = await seedOp(h, t);
    const chain = new FlakyChain(h.chain);
    chain.outcomeQueue = [{ status: "success", ledger: 7 }];
    chain.readTaskFailures.set(t.onchainId, 1); // syncTask inside finishOp dies

    await pollSubmittedOps(deps(h, log, { chain }));
    expect(log.find("poll failed")).toHaveLength(1);
    // The confirm committed before the crash; the task status lags behind.
    expect((await getOp(h, op.opId)).status).toBe("confirmed");
    expect(await getTaskStatus(h, t.taskId)).toBe("approved");
    expect(await reviewCount(h, t.taskId)).toBe(1);

    // Restart: nothing left to poll, reconciliation closes the gap.
    expect((await pollSubmittedOps(deps(h, log, { chain }))).checked).toBe(0);
    await reconcileTasks(deps(h, log, { chain }), 0);
    expect(await getTaskStatus(h, t.taskId)).toBe("paid");
    expect(await reviewCount(h, t.taskId)).toBe(1); // still exactly one payout
  });

  it("two workers processing the same submitted op apply its effects once", async () => {
    const t = await seedTask(h, { status: "approved", chainState: "Released" });
    const op = await seedOp(h, t);
    const chainA = new FlakyChain(h.chain);
    const chainB = new FlakyChain(h.chain);
    chainA.outcomeQueue = [{ status: "success", ledger: 9 }];
    chainB.outcomeQueue = [{ status: "success", ledger: 9 }];
    const logB = new CapturingLog();

    const [a, b] = await Promise.all([
      pollSubmittedOps(deps(h, log, { chain: chainA })),
      pollSubmittedOps(deps(h, logB, { chain: chainB })),
    ]);
    // Either worker may finalise before the other selects; checked is 1 or 2.
    expect(a.checked + b.checked).toBeGreaterThanOrEqual(1);
    expect(a.checked + b.checked).toBeLessThanOrEqual(2);
    expect(a.finished + b.finished).toBe(1); // only one worker finalised it
    expect((await getOp(h, op.opId)).status).toBe("confirmed");
    expect(await getTaskStatus(h, t.taskId)).toBe("paid");
    expect(await reviewCount(h, t.taskId)).toBe(1);
    expect(await taskEventCount(h, t.taskId, "approve_confirmed")).toBe(1);
  });

  it("NOT_FOUND then SUCCESS: never final without a network answer", async () => {
    const t = await seedTask(h, { status: "approved" }); // chain: Submitted
    const op = await seedOp(h, t);
    const chain = new FlakyChain(h.chain);
    const closeTime = Math.floor(Date.now() / 1000);
    chain.outcomeQueue = [{ status: "not_found", latestLedgerCloseTime: closeTime }];

    const first = await pollSubmittedOps(deps(h, log, { chain }));
    expect(first).toEqual({ checked: 1, finished: 0 });
    expect(chain.sendCount).toBe(1); // stored signed tx resent
    const pending = await getOp(h, op.opId);
    expect(pending.status).toBe("submitted");
    expect(pending.error).toBeNull();
    expect(pending.finished_at).toBeNull();
    expect(await getTaskStatus(h, t.taskId)).toBe("approved");
    expect(await reviewCount(h, t.taskId)).toBe(0);

    // The network includes it; restart reaches the chain-consistent state.
    h.chain.direct(t.client.publicKey(), { fn: "approve", taskId: t.onchainId });
    chain.outcomeQueue = [{ status: "success", ledger: 11 }];
    await pollSubmittedOps(deps(h, log, { chain }));
    expect((await getOp(h, op.opId)).status).toBe("confirmed");
    expect(await getTaskStatus(h, t.taskId)).toBe("paid");
    expect(await reviewCount(h, t.taskId)).toBe(1);
  });

  it("NOT_FOUND then FAILED: reverts the pending status and records the error", async () => {
    const t = await seedTask(h, { status: "approved" });
    const op = await seedOp(h, t);
    const chain = new FlakyChain(h.chain);
    chain.outcomeQueue = [
      { status: "not_found", latestLedgerCloseTime: Math.floor(Date.now() / 1000) },
      { status: "failed", ledger: 12, detail: "txFailed: escrow rejected" },
    ];

    await pollSubmittedOps(deps(h, log, { chain }));
    expect((await getOp(h, op.opId)).status).toBe("submitted");
    expect(await getTaskStatus(h, t.taskId)).toBe("approved");

    await pollSubmittedOps(deps(h, log, { chain }));
    const done = await getOp(h, op.opId);
    expect(done.status).toBe("failed");
    expect(done.error).toBe("txFailed: escrow rejected");
    expect(done.ledger).toBe(12);
    expect(done.finished_at).not.toBeNull();
    expect(await getTaskStatus(h, t.taskId)).toBe("under_review");
    expect(await reviewCount(h, t.taskId)).toBe(0);
    const { rows } = await h.db.query<{ status: string }>(
      "select status from submissions where id = $1",
      [t.submissionId],
    );
    expect(rows[0]?.status).toBe("submitted"); // submission not decided
    expect(await taskEventCount(h, t.taskId, "approve_failed")).toBe(1);
  });

  it("transient RPC errors keep the op submitted until the network answers", async () => {
    const t = await seedTask(h, { status: "approved", chainState: "Released" });
    const op = await seedOp(h, t);
    const chain = new FlakyChain(h.chain);
    chain.outcomeQueue = [
      new Error("rpc timeout"),
      new Error("rpc 502"),
      { status: "success", ledger: 13 },
    ];

    for (let i = 0; i < 2; i++) {
      const result = await pollSubmittedOps(deps(h, log, { chain }));
      expect(result).toEqual({ checked: 1, finished: 0 });
      const pending = await getOp(h, op.opId);
      expect(pending.status).toBe("submitted");
      expect(pending.error).toBeNull();
      expect(await getTaskStatus(h, t.taskId)).toBe("approved");
    }
    expect(log.find("outcome check failed")).toHaveLength(2);
    expect(log.find("outcome check failed")[0]?.obj.err).toContain("rpc timeout");

    await pollSubmittedOps(deps(h, log, { chain }));
    expect((await getOp(h, op.opId)).status).toBe("confirmed");
    expect(await getTaskStatus(h, t.taskId)).toBe("paid");
    expect(await reviewCount(h, t.taskId)).toBe(1);
  });

  it("expires a submitted op the network never included before its time bounds", async () => {
    const t = await seedTask(h, { status: "approved" });
    const maxTime = new Date(Date.now() + 60_000);
    const op = await seedOp(h, t, { maxTime });
    const chain = new FlakyChain(h.chain);
    chain.outcomeQueue = [
      { status: "not_found", latestLedgerCloseTime: Math.floor(maxTime.getTime() / 1000) + 5 },
    ];

    await pollSubmittedOps(deps(h, log, { chain }));
    const done = await getOp(h, op.opId);
    expect(done.status).toBe("expired");
    expect(done.error).toBe("not included before its time bounds");
    expect(done.finished_at).not.toBeNull();
    expect(await getTaskStatus(h, t.taskId)).toBe("under_review");
    expect(await reviewCount(h, t.taskId)).toBe(0);
    expect(chain.sendCount).toBe(0); // no resend once it can never be included
  });

  it("a corrupted stored signed XDR never finalises the op; expiry still applies", async () => {
    const t = await seedTask(h, { status: "approved" });
    const op = await seedOp(h, t, { signedXdr: "garbage-xdr" });

    // Real fake chain: outcome NOT_FOUND, resend of the garbage XDR throws
    // inside send and is swallowed — the op must stay submitted, not final.
    const first = await pollSubmittedOps(deps(h, log));
    expect(first).toEqual({ checked: 1, finished: 0 });
    expect(log.find("resend failed")).toHaveLength(1);
    expect((await getOp(h, op.opId)).status).toBe("submitted");
    expect(await getTaskStatus(h, t.taskId)).toBe("approved");

    // Once the network closes a ledger past max time, it expires cleanly.
    h.chain.closeTime = Math.floor(Date.now() / 1000) + 400;
    await pollSubmittedOps(deps(h, log));
    const done = await getOp(h, op.opId);
    expect(done.status).toBe("expired");
    expect(done.error).toBe("not included before its time bounds");
    expect(await getTaskStatus(h, t.taskId)).toBe("under_review");
    expect(await reviewCount(h, t.taskId)).toBe(0);
  });

  it("a DB error expiring prepared ops leaves them prepared for the restart", async () => {
    const t = await seedTask(h);
    const op = await seedOp(h, t, {
      status: "prepared",
      signedXdr: null,
      maxTime: new Date(Date.now() - 1_000),
    });
    const faulty = new FaultyDb(h.db, (sql) => sql.includes("update chain_ops"));
    await expect(expirePreparedOps(deps(h, log, { db: faulty.asDb() }))).rejects.toThrow(
      "injected db failure",
    );
    expect((await getOp(h, op.opId)).status).toBe("prepared");

    expect(await expirePreparedOps(deps(h, log))).toBe(1);
    expect((await getOp(h, op.opId)).status).toBe("expired");
  });
});

describe("event indexing crashes", () => {
  beforeEach(async () => {
    await resetState(h);
  });

  it("crash after DB update but before indexing: restart indexes idempotently", async () => {
    const t = await seedTask(h, { status: "paid", chainState: "Released" });
    const op = await seedOp(h, t, { status: "confirmed" });
    expect((await getOp(h, op.opId)).status).toBe("confirmed");
    const events = new FakeEvents();
    const page = eventPage("cursor-1", [chainEvent("ev-1", t.onchainId)]);
    events.queue = [page];

    expect(await indexEvents(deps(h, log, { events }))).toBe(1);
    expect(await countRows(h, "select count(*) as n from chain_events")).toBe(1);
    expect(await getTaskStatus(h, t.taskId)).toBe("paid");
    const { rows } = await h.db.query<{ cursor: string }>(
      "select cursor from indexer_state where key = 'escrow'",
    );
    expect(rows[0]?.cursor).toBe("cursor-1");

    // Simulate the cursor commit being lost (crash/rollback): the same page
    // is fetched again and must not duplicate the event or move the task.
    await h.db.query("delete from indexer_state where key = 'escrow'");
    events.queue = [page];
    expect(await indexEvents(deps(h, log, { events }))).toBe(1);
    expect(await countRows(h, "select count(*) as n from chain_events")).toBe(1);
    expect(await getTaskStatus(h, t.taskId)).toBe("paid");
  });

  it("crash during an event page write rolls the page and cursor back together", async () => {
    const a = await seedTask(h, { status: "open", chainState: "Refunded" });
    const b = await seedTask(h, { status: "open", chainState: "Refunded" });
    await h.db.query(
      "insert into indexer_state (key, cursor, ledger) values ('escrow', 'cursor-0', 9000)",
    );
    const events = new FakeEvents();
    const page = eventPage("cursor-2", [
      chainEvent("ev-a", a.onchainId, "refunded"),
      chainEvent("ev-b", b.onchainId, "refunded"),
      chainEvent("ev-c", null, "refunded"),
    ]);
    events.queue = [page];
    // Crash on the second event insert of the page.
    let inserts = 0;
    const faulty = new FaultyDb(
      h.db,
      (sql) => sql.includes("insert into chain_events") && ++inserts === 2,
    );

    await expect(indexEvents(deps(h, log, { db: faulty.asDb(), events }))).rejects.toThrow(
      "injected db failure",
    );
    // Nothing from the page is visible and the cursor did not advance.
    expect(await countRows(h, "select count(*) as n from chain_events")).toBe(0);
    const { rows } = await h.db.query<{ cursor: string }>(
      "select cursor from indexer_state where key = 'escrow'",
    );
    expect(rows[0]?.cursor).toBe("cursor-0");
    expect(await getTaskStatus(h, a.taskId)).toBe("open");

    // Restart re-fetches the same page: all events land exactly once and
    // the touched tasks sync to the chain state.
    events.queue = [page];
    expect(await indexEvents(deps(h, log, { events }))).toBe(3);
    expect(await countRows(h, "select count(*) as n from chain_events")).toBe(3);
    expect(await getTaskStatus(h, a.taskId)).toBe("refunded");
    expect(await getTaskStatus(h, b.taskId)).toBe("refunded");
    const { rows: after } = await h.db.query<{ cursor: string }>(
      "select cursor from indexer_state where key = 'escrow'",
    );
    expect(after[0]?.cursor).toBe("cursor-2");
  });

  it("a failing event fetch resets a stale cursor and the next fetch recovers", async () => {
    const t = await seedTask(h, { status: "open", chainState: "Refunded" });
    await h.db.query(
      "insert into indexer_state (key, cursor, ledger) values ('escrow', 'stale', 100)",
    );
    const events = new FakeEvents();
    events.queue = [new Error("cursor out of retention")];

    expect(await indexEvents(deps(h, log, { events }))).toBe(0);
    expect(events.calls[0]).toEqual({ cursor: "stale" });
    expect(log.find("event fetch failed; resetting cursor")).toHaveLength(1);
    expect(await countRows(h, "select count(*) as n from indexer_state")).toBe(0);

    events.queue = [eventPage("cursor-3", [chainEvent("ev-r", t.onchainId, "refunded")])];
    expect(await indexEvents(deps(h, log, { events }))).toBe(1);
    expect(events.calls[1]).toEqual({ startLedger: events.latest - 1000 });
    expect(await getTaskStatus(h, t.taskId)).toBe("refunded");
  });

  it("catches up through delayed event pages after indexer lag", async () => {
    const t = await seedTask(h, { status: "open", chainState: "Refunded" });
    const events = new FakeEvents();
    events.latest = 12_000;
    events.queue = [
      eventPage("lag-page-1", [{ ...chainEvent("lagged", t.onchainId), ledger: 9_500 }]),
      eventPage("lag-page-2", [chainEvent("caught-up", t.onchainId)]),
    ];

    expect(await indexEvents(deps(h, log, { events }))).toBe(1);
    expect(await indexEvents(deps(h, log, { events }))).toBe(1);
    expect(events.calls).toEqual([{ startLedger: 11_000 }, { cursor: "lag-page-1" }]);
    expect(await countRows(h, "select count(*) as n from chain_events")).toBe(2);
    expect(await getTaskStatus(h, t.taskId)).toBe("refunded");
  });

  it("reconciles task state from the canonical chain after an indexed reorg event", async () => {
    const t = await seedTask(h, { status: "under_review", chainState: "Refunded" });
    const events = new FakeEvents();
    events.queue = [
      eventPage("reorg-cursor", [chainEvent("orphaned-release", t.onchainId, "released")]),
    ];

    expect(await indexEvents(deps(h, log, { events }))).toBe(1);
    expect(await getTaskStatus(h, t.taskId)).toBe("refunded");
    expect(await countRows(h, "select count(*) as n from chain_events")).toBe(1);
  });
});

describe("reconciliation crashes", () => {
  beforeEach(async () => {
    await resetState(h);
  });

  it("a failing task sync is logged, others still sync, restart finishes it", async () => {
    const a = await seedTask(h, { status: "under_review", chainState: "Released" });
    const b = await seedTask(h, { status: "open", chainState: "Refunded" });
    const chain = new FlakyChain(h.chain);
    chain.readTaskFailures.set(a.onchainId, 1);

    expect(await reconcileTasks(deps(h, log, { chain }), 0)).toBe(2);
    expect(await getTaskStatus(h, b.taskId)).toBe("refunded");
    expect(await getTaskStatus(h, a.taskId)).toBe("under_review"); // untouched
    const failures = log.find("sync failed");
    expect(failures).toHaveLength(1);
    expect(failures[0]?.obj.taskId).toBe(a.taskId);
    expect(failures[0]?.obj.err).toContain("could not read escrow state");

    // Restart: A syncs to the chain state; B is terminal and skipped.
    await reconcileTasks(deps(h, log, { chain }), 0);
    expect(await getTaskStatus(h, a.taskId)).toBe("paid");
  });

  it("a DB crash mid-sync rolls back; restart reaches the chain state", async () => {
    const t = await seedTask(h, { status: "open", chainState: "Refunded" });
    const faulty = new FaultyDb(h.db, (sql) => sql.includes("update tasks set"));

    await reconcileTasks(deps(h, log, { db: faulty.asDb() }), 0);
    expect(log.find("sync failed")).toHaveLength(1);
    expect(await getTaskStatus(h, t.taskId)).toBe("open");
    const { rows } = await h.db.query<{ last_synced_at: Date | null }>(
      "select last_synced_at from tasks where id = $1",
      [t.taskId],
    );
    expect(rows[0]?.last_synced_at).toBeNull(); // rollback left no trace

    await reconcileTasks(deps(h, log), 0);
    expect(await getTaskStatus(h, t.taskId)).toBe("refunded");
  });
});

describe("worker loop resilience", () => {
  beforeEach(async () => {
    await resetState(h);
  });

  it("failing sync, event fetch and DB errors do not stop the loop", async () => {
    const t = await seedTask(h, { status: "approved", chainState: "Released" });
    const op = await seedOp(h, t);
    const stuck = await seedTask(h, { status: "open", chainState: "Refunded" });
    const chain = new FlakyChain(h.chain);
    chain.outcomeQueue = [{ status: "success", ledger: 21 }];
    chain.readTaskFailures.set(stuck.onchainId, 100); // its sync always fails
    const events = new FakeEvents();
    events.queue = [
      new Error("rpc events unavailable"),
      eventPage("cursor-loop", [chainEvent("ev-loop", t.onchainId)]),
      eventPage("cursor-loop", []),
      eventPage("cursor-loop", []),
      eventPage("cursor-loop", []),
      eventPage("cursor-loop", []),
    ];
    // The very first DB statement of the first iteration crashes.
    const faulty = new FaultyDb(h.db, (sql) => sql.includes("from chain_ops"), 1);

    const stop = startWorker(deps(h, log, { db: faulty.asDb(), chain, events }), 5);
    try {
      await waitFor(async () => (await getOp(h, op.opId)).status === "confirmed");
      await waitFor(
        async () => (await countRows(h, "select count(*) as n from chain_events")) === 1,
      );
      await waitFor(async () => log.find("sync failed").length > 0);
    } finally {
      await stop();
    }
    expect(log.find("worker iteration failed").length).toBeGreaterThanOrEqual(1);
    expect(log.find("event fetch failed; resetting cursor")).toHaveLength(1);
    expect(await getTaskStatus(h, t.taskId)).toBe("paid");
    expect(await reviewCount(h, t.taskId)).toBe(1);
    // The stuck task never blocked the loop and was never guessed at.
    expect(await getTaskStatus(h, stuck.taskId)).toBe("open");
  });
});
