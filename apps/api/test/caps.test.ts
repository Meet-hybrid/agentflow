import { StrKey } from "@stellar/stellar-sdk";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { call, type Harness, setup, signIn, taskBody } from "./helpers.ts";

let h: Harness;
let client: Awaited<ReturnType<typeof signIn>>;

beforeEach(async () => {
  h = await setup({
    assets: [
      { code: "XLM", contractId: StrKey.encodeContract(Buffer.alloc(32, 1)), decimals: 7 },
      { code: "USD", contractId: StrKey.encodeContract(Buffer.alloc(32, 2)), decimals: 7 },
    ],
  });
  client = await signIn(h);
});

afterEach(async () => h.close());

async function draft(amount = "12.5", asset = "XLM") {
  const result = await call(
    h,
    "POST",
    "/tasks",
    client,
    taskBody({
      title: `Cap task ${crypto.randomUUID()}`,
      reward: { amount, asset },
    }),
  );
  expect(result.status).toBe(201);
  return result.body.id as string;
}

async function setCap(asset: string, period: string, amount: string) {
  return call(h, "PUT", "/spending-caps", client, { asset, period, amount });
}

async function prepare(taskId: string) {
  return call(h, "POST", `/tasks/${taskId}/chain-ops`, client, { action: "fund" });
}

describe("client reward spending caps (#146)", () => {
  it("accepts seven decimal places, zero, lowering and removal", async () => {
    expect((await setCap("XLM", "daily", "1.0000001")).status).toBe(200);
    expect((await setCap("XLM", "daily", "0")).status).toBe(200);
    expect((await setCap("XLM", "daily", "0.5")).status).toBe(200);
    const listed = await call(h, "GET", "/spending-caps", client);
    expect(
      listed.body.find(
        (item: { asset: string; period: string }) =>
          item.asset === "XLM" && item.period === "daily",
      ),
    ).toMatchObject({ cap: "0.5", usage: "0", remaining: "0.5" });
    expect((await call(h, "DELETE", "/spending-caps/XLM/daily", client)).status).toBe(200);
    expect((await setCap("XLM", "daily", "1.00000001")).status).toBe(400);
  });

  it("counts each prepared reward once, permits exact limits, and excludes failed operations", async () => {
    for (const period of ["daily", "weekly", "total"]) {
      expect((await setCap("XLM", period, "25")).status).toBe(200);
    }
    const first = await draft();
    const op = await prepare(first);
    expect(op.status).toBe(201);
    expect((await prepare(first)).body.id).toBe(op.body.id);

    const second = await prepare(await draft());
    expect(second.status).toBe(201);
    await h.db.query("update chain_ops set status='submitted' where id=$1", [op.body.id]);
    await h.db.query("update chain_ops set status='confirmed' where id=$1", [second.body.id]);
    const over = await prepare(await draft("0.0000001"));
    expect(over.status).toBe(409);
    expect(over.body.error.code).toBe("SPENDING_CAP_EXCEEDED");
    expect(over.body.error.message).toContain("current usage");

    await h.db.query("update chain_ops set status='failed' where id=$1", [op.body.id]);
    expect((await prepare(await draft("12.5"))).status).toBe(201);
  });

  it("does not count expired funding operations or allow a zero cap", async () => {
    await setCap("XLM", "total", "12.5");
    const expired = await prepare(await draft());
    expect(expired.status).toBe(201);
    await h.db.query("update chain_ops set status='expired' where id=$1", [expired.body.id]);
    expect((await prepare(await draft())).status).toBe(201);
    await setCap("XLM", "total", "0");
    const blocked = await prepare(await draft());
    expect(blocked.status).toBe(409);
    const projection = await call(
      h,
      "GET",
      "/spending-caps/projection?asset=XLM&amount=0.0000001",
      client,
    );
    expect(projection.body.allowed).toBe(false);
  });

  it("isolates assets and serializes concurrent prepares", async () => {
    await setCap("XLM", "total", "12.5");
    await setCap("USD", "total", "25");
    const results = await Promise.all([prepare(await draft()), prepare(await draft())]);
    expect(results.map((result) => result.status).sort()).toEqual([201, 409]);
    expect((await prepare(await draft("25", "USD"))).status).toBe(201);
  });

  it("does not charge a previously prepared operation when the cap is lowered", async () => {
    await setCap("XLM", "total", "25");
    const taskId = await draft();
    const prepared = await prepare(taskId);
    await setCap("XLM", "total", "0");
    const retry = await prepare(taskId);
    expect(retry.status).toBe(201);
    expect(retry.body.id).toBe(prepared.body.id);
    expect((await prepare(await draft())).status).toBe(409);
  });

  it("documents cap limits and usage through OpenAPI", async () => {
    const openapi = await call(h, "GET", "/openapi.json");
    expect(openapi.body.paths["/spending-caps"].put.requestBody).toBeDefined();
    expect(openapi.body.paths["/spending-caps/projection"].get.parameters).toHaveLength(2);
  });
});
