import assert from "node:assert/strict";
import test from "node:test";
import { formatXlm, fundProblem, isTaskId, offersFor, type Task, xlmToStroops } from "./logic.ts";

const CLIENT = `G${"A".repeat(55)}`;
const AGENT = `G${"B".repeat(55)}`;
const OTHER = `G${"C".repeat(55)}`;

const base: Task = {
  client: CLIENT,
  token: "C",
  amount: 100_000_000n,
  deadline: 1_000,
  arbiter: OTHER,
  reviewWindow: 600,
  payee: null,
  evidence: null,
  submittedAt: 0,
  rejections: 0,
  rejectedAt: 0,
  state: "Funded",
};

const ready = (task: Task, who: string, now: number) =>
  offersFor(task, who, now)
    .filter((o) => o.ready)
    .map((o) => o.action)
    .sort();

test("a funded task can be assigned or refunded by its client only", () => {
  assert.deepEqual(ready(base, CLIENT, 10), ["assign", "refund"]);
  assert.deepEqual(ready(base, AGENT, 10), []);
  assert.deepEqual(offersFor(base, null, 10), []);
});

test("assigning closes at the deadline, refunding does not", () => {
  assert.deepEqual(ready(base, CLIENT, 1_000), ["refund"]);
});

test("the agent submits until the deadline, inclusive", () => {
  const task = { ...base, state: "Assigned" as const, payee: AGENT };
  assert.ok(ready(task, AGENT, 1_000).includes("submit"));
  assert.ok(!ready(task, AGENT, 1_001).includes("submit"));
});

test("the client refunds an assigned task only after the deadline", () => {
  const task = { ...base, state: "Assigned" as const, payee: AGENT };
  assert.ok(!ready(task, CLIENT, 1_000).includes("refund"));
  assert.ok(ready(task, CLIENT, 1_001).includes("refund"));
});

test("after a rejection the agent keeps one review window to dispute before a refund", () => {
  const task = {
    ...base,
    state: "Assigned" as const,
    payee: AGENT,
    rejections: 1,
    rejectedAt: 900,
  };
  assert.ok(!ready(task, CLIENT, 1_400).includes("refund"));
  assert.ok(ready(task, CLIENT, 1_500).includes("refund"));
});

test("reject closes and claim opens exactly when the review window ends", () => {
  const task = { ...base, state: "Submitted" as const, payee: AGENT, submittedAt: 500 };
  assert.deepEqual(ready(task, CLIENT, 1_099), ["approve", "dispute", "reject"]);
  assert.deepEqual(ready(task, CLIENT, 1_100), ["approve", "dispute"]);
  assert.ok(!ready(task, AGENT, 1_099).includes("claim"));
  assert.ok(ready(task, AGENT, 1_100).includes("claim"));
});

test("finished and disputed tasks offer nothing to either party", () => {
  for (const state of ["Released", "Refunded", "Resolved", "Disputed"] as const) {
    const task = { ...base, state, payee: AGENT };
    assert.deepEqual(offersFor(task, CLIENT, 10), []);
    assert.deepEqual(offersFor(task, AGENT, 10), []);
  }
});

test("XLM amounts convert exactly and reject bad input", () => {
  assert.equal(xlmToStroops("1.5"), 15_000_000n);
  assert.equal(xlmToStroops("0.0000001"), 1n);
  assert.equal(formatXlm(15_000_000n), "1.5 XLM");
  assert.throws(() => xlmToStroops("1.00000001"));
  assert.throws(() => xlmToStroops("1.2.3"));
  assert.throws(() => xlmToStroops("abc"));
});

test("funding checks amount and deadline like the contract", () => {
  assert.equal(fundProblem("10", 3_600), null);
  assert.match(fundProblem("0", 3_600) ?? "", /more than 0/);
  assert.match(fundProblem("10", 91 * 86_400) ?? "", /90 days/);
});

test("task ids are 32 bytes of hex", () => {
  assert.ok(isTaskId("a".repeat(64)));
  assert.ok(!isTaskId("a".repeat(63)));
  assert.ok(!isTaskId("g".repeat(64)));
});
