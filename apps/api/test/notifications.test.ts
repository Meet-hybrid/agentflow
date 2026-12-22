import { Keypair } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, expect, it } from "vitest";
import { withTx } from "../src/db/pool.ts";
import { notify } from "../src/services/tasks.ts";
import { expirePreparedOps, pollSubmittedOps } from "../src/worker.ts";
import {
  buildSubmission,
  call,
  chainOp,
  type Harness,
  SPEC,
  setup,
  signIn,
  taskBody,
  type Who,
} from "./helpers.ts";

let h: Harness;
beforeAll(async () => {
  h = await setup();
});
afterAll(async () => h?.close());
const deps = () => ({ ...h, log: { info() {}, warn() {}, error() {} } });
const list = async (who: Who, query = "") =>
  (await call(h, "GET", `/notifications${query}`, who)).body;
const types = async (who: Who) => (await list(who)).items.map((n: { type: string }) => n.type);
async function assigned() {
  const client = await signIn(h),
    operator = await signIn(h),
    kp = Keypair.random();
  const reg = await call(h, "POST", "/agents", operator, {
    name: "Notices",
    payoutAddress: kp.publicKey(),
    capabilities: [{ taskType: "csv-aggregate" }],
  });
  const agent = { kp, token: reg.body.apiKey };
  const id = (await call(h, "POST", "/tasks", client, taskBody())).body.id;
  const act = async (who: Who, body: object) => {
    expect((await chainOp(h, id, who, body)).status).toBe(200);
    expect((await pollSubmittedOps(deps())).finished).toBe(1);
  };
  await act(client, { action: "fund" });
  const apply = () => call(h, "POST", `/tasks/${id}/applications`, agent, { message: "Available" });
  const applicationId = (await apply()).body.id;
  await apply();
  await act(client, { action: "accept_application", applicationId });
  const submit = async () => {
    const sub = await call(
      h,
      "POST",
      `/tasks/${id}/submissions`,
      agent,
      await buildSubmission(SPEC),
    );
    await act(agent, { action: "submit", submissionId: sub.body.id });
  };
  return { id, agent, client, operator, act, submit };
}
it("delivers once per round, excludes actors and isolates reads across pages", async () => {
  const { client, operator, agent, act, submit } = await assigned();
  await submit();
  await act(client, { action: "reject", reason: "Please check again" });
  await submit();
  await act(client, { action: "approve" });
  expect(await types(client)).toEqual(["submission", "submission", "application"]);
  expect(await types(operator)).toEqual(["payment", "rejection", "assignment"]);
  const page = await list(client, "?limit=2");
  const last = await list(client, `?cursor=${page.nextCursor}`);
  expect(last.items).toHaveLength(1);
  expect(last.items[0].type).toBe("application");
  expect(last.nextCursor).toBeNull();
  const path = `/notifications/${last.items[0].id}/read`;
  expect((await call(h, "POST", path, operator)).status).toBe(404);
  expect((await call(h, "GET", "/notifications", agent)).status).toBe(401);
  expect((await call(h, "GET", "/notifications")).status).toBe(401);
  const first = await call(h, "POST", path, client);
  expect(first.body.readAt).toBeTruthy();
  expect((await call(h, "POST", path, client)).body).toEqual(first.body);
  const count = async (who: Who) =>
    (await call(h, "GET", "/notifications/unread-count", who)).body.count;
  expect(await count(client)).toBe(2);
  await call(h, "POST", "/notifications/read-all", client);
  expect(await count(client)).toBe(0);
  expect(await count(operator)).toBe(3);
});
it("routes disputes to the other party and arbiter and decisions to both parties", async () => {
  const arbiter = await signIn(h, h.arbiter);
  const { act, client, operator, agent, submit } = await assigned();
  await submit();
  await act(agent, { action: "dispute", reason: "fair work" });
  await act(arbiter, { action: "resolve", payeeBps: 6000, reason: "partial" });
  expect(await types(arbiter)).toEqual(["dispute_opened"]);
  expect(await types(client)).toEqual([
    "dispute_resolved",
    "dispute_opened",
    "submission",
    "application",
  ]);
  expect(await types(operator)).toEqual(["dispute_resolved", "assignment"]);
});
it("reports failed and expired operations to the requester, and refunds to the operator", async () => {
  const { id, client, operator, act } = await assigned();
  const now = h.chain.now;
  try {
    h.chain.now += 3 * 86400;
    h.chain.next = "fail";
    await act(client, { action: "refund" });
    const prep = await call(h, "POST", `/tasks/${id}/chain-ops`, client, { action: "refund" });
    await h.db.query("update chain_ops set max_time=now()-interval '1 minute' where id=$1", [
      prep.body.id,
    ]);
    expect(await expirePreparedOps(deps())).toBe(1);
    expect(await expirePreparedOps(deps())).toBe(0);
    await act(client, { action: "refund" });
    expect(await types(client)).toEqual(["chain_expired", "chain_failed", "application"]);
    expect(await types(operator)).toEqual(["refund", "assignment"]);
  } finally {
    h.chain.now = now;
  }
});
it("rolls back notices and deduplicates repeated events", async () => {
  const { id, client } = await assigned();
  const recipient = (await call(h, "GET", "/me", client)).body.user.id;
  const record = (rollback: boolean) =>
    withTx(h.db, async (tx) => {
      await notify(tx, id, "submission", "event", [recipient], null);
      if (rollback) throw Error("rollback");
    });
  await expect(record(true)).rejects.toThrow("rollback");
  expect(await types(client)).toEqual(["application"]);
  await record(false);
  await record(false);
  expect(await types(client)).toEqual(["submission", "application"]);
});
