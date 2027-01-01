import { Keypair } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { jsonLogger, redactText } from "../src/observability.ts";
import { runWorkerIteration } from "../src/worker.ts";
import { call, type Harness, setup, sign, signIn, taskBody } from "./helpers.ts";

type Line = Record<string, unknown>;

let h: Harness;
let raw: string[] = [];
const sponsorSecret = Keypair.random().secret();
const lines = () => raw.map((line) => JSON.parse(line) as Line);
const requests = () => lines().filter((line) => line.event === "request");

beforeAll(async () => {
  h = await setup({
    sponsorEnabled: true,
    sponsorSecret,
    logLevel: "info",
    logStream: { write: (line) => raw.push(line) },
  });
});
afterAll(async () => {
  await h?.close();
});
beforeEach(() => {
  raw = [];
});

describe("API request logs", () => {
  it("writes one line per request with the route pattern, status and duration", async () => {
    const id = "00000000-0000-4000-8000-000000000000";
    const res = await h.app.inject({
      method: "GET",
      url: `/tasks/${id}?token=must-not-be-logged`,
      headers: { "x-trace-id": "trace-one-line" },
    });
    expect(res.statusCode).toBeGreaterThanOrEqual(400);

    expect(requests()).toHaveLength(1);
    expect(requests()[0]).toMatchObject({
      traceId: "trace-one-line",
      method: "GET",
      route: "/tasks/:id",
      statusCode: res.statusCode,
      durationMs: expect.any(Number),
      time: expect.any(Number),
      level: 30,
    });
    expect(raw.join("")).not.toContain("must-not-be-logged");
    expect(raw.join("")).not.toContain(id);
  });

  it("replaces an invalid x-trace-id and never logs it", async () => {
    const res = await h.app.inject({
      method: "GET",
      url: "/health",
      headers: { "x-trace-id": "not a valid id" },
    });
    expect(res.headers["x-trace-id"]).toMatch(/^[0-9a-f-]{36}$/);
    expect(requests()[0]?.traceId).toBe(res.headers["x-trace-id"]);
    expect(raw.join("")).not.toContain("not a valid id");
  });

  it("does not let the caller choose a new task's id", async () => {
    const client = await signIn(h);
    const headers = { "x-trace-id": "trace-create-task" };
    const first = await call(h, "POST", "/tasks", client, taskBody(), headers);
    const second = await call(h, "POST", "/tasks", client, taskBody(), headers);
    expect([first.status, second.status]).toEqual([201, 201]);
    expect(first.body.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(second.body.id).not.toBe(first.body.id);
  });

  it("logs the cause of a 500 but keeps it out of the response", async () => {
    const query = h.db.query;
    h.db.query = (async () => {
      throw new Error("internal database detail");
    }) as unknown as typeof h.db.query;
    try {
      const res = await h.app.inject({ method: "GET", url: "/health" });
      expect(res.statusCode).toBe(500);
      expect(res.json().error.code).toBe("INTERNAL");
      expect(res.body).not.toContain("internal database detail");
    } finally {
      h.db.query = query;
    }
    const error = lines().find((line) => line.level === 50);
    expect(error?.err).toMatchObject({
      message: "internal database detail",
      stack: expect.any(String),
    });
  });

  it("keeps tokens, signed transactions and the sponsor key out of logs and responses", async () => {
    const client = await signIn(h);
    const created = await call(h, "POST", "/tasks", client, taskBody());
    const prepared = await call(h, "POST", `/tasks/${created.body.id}/chain-ops`, client, {
      action: "fund",
    });
    const signedXdr = sign(prepared.body.xdr, client.kp);
    const sent = await call(h, "POST", `/chain-ops/${prepared.body.id}/signed`, client, {
      signedXdr,
      sponsor: true,
    });
    expect(sent.body).toMatchObject({ status: "submitted", sponsored: true });
    const logged = raw.join("");
    for (const secret of [client.token, signedXdr, sponsorSecret]) {
      expect(logged).not.toContain(secret);
    }
    expect(JSON.stringify([prepared.body, sent.body])).not.toContain(sponsorSecret);
  });
});

describe("worker logs", () => {
  it("writes one summary per job with its counts and duration", async () => {
    const out: string[] = [];
    const log = jsonLogger("info", (line) => out.push(line));
    await runWorkerIteration({ db: h.db, chain: h.chain, events: h.chain, log }, 0);
    const jobs = out.map((line) => JSON.parse(line) as Line).filter((line) => line.event === "job");
    expect(jobs.map((line) => line.job)).toEqual([
      "poll_submitted_ops",
      "expire_prepared_ops",
      "deliver_webhooks",
      "deliver_emails",
      "index_events",
      "reconcile_tasks",
    ]);
    for (const job of jobs) expect(job.durationMs).toEqual(expect.any(Number));
    expect(jobs[0]).toMatchObject({ checked: expect.any(Number), finished: expect.any(Number) });
    expect(jobs[1]).toMatchObject({ count: expect.any(Number) });
  });

  it("drops lines below the configured level", () => {
    const out: string[] = [];
    const log = jsonLogger("warn", (line) => out.push(line));
    log.info({ event: "job" }, "hidden");
    log.warn({ event: "worker" }, "shown");
    log.error({ event: "worker" }, "shown too");
    expect(out.map((line) => JSON.parse(line).msg)).toEqual(["shown", "shown too"]);

    const silent: string[] = [];
    jsonLogger("silent", (line) => silent.push(line)).error({}, "hidden");
    expect(silent).toEqual([]);
  });

  it("drops unknown fields and nested objects, and redacts secrets in error text", () => {
    const out: string[] = [];
    const secret = Keypair.random().secret();
    jsonLogger("info", (line) => out.push(line)).error(
      {
        opId: "op-1",
        authorization: "Bearer abc",
        taskId: { nested: "user input" },
        err: `key ${secret} at postgres://user:hunter2@db/agentflow`,
      },
      "failed",
    );
    const line = JSON.parse(out[0] as string) as Line;
    expect(line).toMatchObject({ level: "error", msg: "failed", opId: "op-1" });
    expect(line).not.toHaveProperty("authorization");
    expect(line).not.toHaveProperty("taskId");
    expect(out[0]).not.toContain(secret);
    expect(out[0]).not.toContain("hunter2");
  });

  it("redacts keys, tokens and signed transactions in free text", () => {
    expect(redactText("Bearer abc.def and afk_live_123")).toBe("Bearer [redacted] and [redacted]");
    expect(redactText(`xdr ${"A".repeat(240)}==`)).toBe("xdr [redacted]");
    expect(redactText("task not found")).toBe("task not found");
  });
});
