import { Keypair } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { indexEvents } from "../src/worker.ts";
import { call, type Harness, setup, signIn, taskBody } from "./helpers.ts";

let h: Harness;
let taskId: string;
const log = { info: () => {}, warn: () => {}, error: () => {} };

beforeAll(async () => {
  h = await setup();
  const client = await signIn(h);
  const res = await call(h, "POST", "/tasks", client, taskBody());
  taskId = res.body.id;
  // The fake chain emits a Resolved event, as the escrow contract would.
  h.chain.emitted.push({
    id: "evt-resolved-1",
    ledger: 42,
    txHash: "ab".repeat(32),
    name: "Resolved",
    taskId: res.body.onchainId,
    data: { payee_bps: 7000, payee_amount: "87500000", client_amount: "37500000" },
  });
});
afterAll(() => h.close());

describe("arbiter decision audit trail (#87)", () => {
  it("records from indexed chain events and replays without duplicates", async () => {
    const deps = {
      db: h.db,
      chain: h.chain,
      events: h.chain,
      log,
      arbiterAddress: h.arbiter.publicKey(),
    };
    await indexEvents(deps);
    await indexEvents(deps); // replay same event
    const res = await call(h, "GET", "/arbiter/decisions");
    expect(res.status).toBe(200);
    expect(res.body).toHaveLength(1);
    expect(res.body[0]).toMatchObject({
      task_id: taskId,
      arbiter_address: h.arbiter.publicKey(),
      payee_bps: 7000,
      ledger: 42,
      tx_hash: "ab".repeat(32),
    });
    expect(res.body[0].decided_at).toBeTruthy();
  });
  it("filters by task and arbiter", async () => {
    expect((await call(h, "GET", `/arbiter/decisions?task=${taskId}`)).body).toHaveLength(1);
    expect(
      (await call(h, "GET", `/arbiter/decisions?arbiter=${h.arbiter.publicKey()}`)).body,
    ).toHaveLength(1);
    expect(
      (await call(h, "GET", `/arbiter/decisions?arbiter=${Keypair.random().publicKey()}`)).body,
    ).toHaveLength(0);
    expect((await call(h, "GET", "/arbiter/decisions?arbiter=nope")).status).toBe(400);
  });
  it("cannot be written by a client request", async () => {
    const who = await signIn(h);
    const res = await call(h, "POST", "/arbiter/decisions", who, { payeeBps: 1 });
    expect(res.status).toBe(404);
  });
});
