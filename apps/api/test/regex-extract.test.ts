import { hashJson } from "@agentflow/shared";
import { Keypair } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pollSubmittedOps } from "../src/worker.ts";
import { call, chainOp, type Harness, setup, signIn, taskBody } from "./helpers.ts";

let h: Harness;
const log = { info() {}, warn() {}, error() {} };
const worker = () => pollSubmittedOps({ db: h.db, chain: h.chain, log });

beforeAll(async () => {
  h = await setup();
});
afterAll(() => h?.close());

const spec = (overrides: Record<string, unknown> = {}) => ({
  type: "regex-extract",
  version: 1,
  text: "order A-12, order B-7",
  pattern: "[A-Z]-\\d+",
  flags: "g",
  ...overrides,
});

describe("regex-extract tasks", () => {
  it("refuses unsafe patterns and patterns that hit the time limit", async () => {
    const client = await signIn(h);
    const create = (s: object) => call(h, "POST", "/tasks", client, taskBody({ spec: s }));
    expect((await create(spec({ pattern: "(a+)+b" }))).status).toBe(400);
    const slow = await create(spec({ text: "a".repeat(60), pattern: "(a|a)*b" }));
    expect(slow.status).toBe(400);
    expect(slow.body.error.message).toContain("time limit exceeded");
  }, 30_000);

  it("marks a wrong list of matches as not matching", async () => {
    const client = await signIn(h);
    const created = await call(h, "POST", "/tasks", client, taskBody({ spec: spec() }));
    expect(created.status).toBe(201);
    const id = created.body.id as string;
    await chainOp(h, id, client, { action: "fund" });
    await worker();
    const operator = await signIn(h);
    const payout = Keypair.random();
    const agent = await call(h, "POST", "/agents", operator, {
      name: "regex-agent",
      payoutAddress: payout.publicKey(),
      capabilities: [{ taskType: "regex-extract" }],
    });
    const key = agent.body.apiKey as string;
    const applied = await call(h, "POST", `/tasks/${id}/applications`, key, { message: "ok" });
    await chainOp(h, id, client, {
      action: "accept_application",
      applicationId: applied.body.id,
    });
    await worker();
    const output = { matches: ["B-7", "A-12"] };
    const now = new Date().toISOString();
    const submitted = await call(h, "POST", `/tasks/${id}/submissions`, key, {
      idempotencyKey: crypto.randomUUID(),
      output,
      evidence: {
        executor: "test",
        specSha256: await hashJson(spec()),
        outputSha256: await hashJson(output),
        startedAt: now,
        finishedAt: now,
        durationMs: 1,
      },
    });
    expect(submitted.status).toBe(201);
    expect(submitted.body.verification.matches).toBe(false);
  }, 30_000);
});
