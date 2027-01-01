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

const spec = { type: "regex-extract", version: 1, text: "a1 b22", pattern: "\\d+", flags: "" };

/** A funded task with an assigned agent, ready for a submission. */
async function assignedTask() {
  const client = await signIn(h);
  const created = await call(h, "POST", "/tasks", client, taskBody({ spec }));
  expect(created.status).toBe(201);
  const id = created.body.id as string;
  await chainOp(h, id, client, { action: "fund" });
  await worker();
  const agent = await call(h, "POST", "/agents", await signIn(h), {
    name: "version-agent",
    payoutAddress: Keypair.random().publicKey(),
    capabilities: [{ taskType: "regex-extract" }],
  });
  const key = agent.body.apiKey as string;
  const applied = await call(h, "POST", `/tasks/${id}/applications`, key, { message: "ok" });
  await chainOp(h, id, client, { action: "accept_application", applicationId: applied.body.id });
  await worker();
  return { id, key };
}

async function submit(id: string, key: string, matches: string[]) {
  const output = { matches };
  const now = new Date().toISOString();
  return call(h, "POST", `/tasks/${id}/submissions`, key, {
    idempotencyKey: crypto.randomUUID(),
    output,
    evidence: {
      executor: "test",
      specSha256: await hashJson(spec),
      outputSha256: await hashJson(output),
      startedAt: now,
      finishedAt: now,
      durationMs: 1,
    },
  });
}

describe("task type versions", () => {
  it("refuses a task with an unknown type or version", async () => {
    const client = await signIn(h);
    for (const unknown of [
      { ...spec, version: 2 },
      { ...spec, type: "nope" },
      { ...spec, type: "constructor" },
    ]) {
      const created = await call(h, "POST", "/tasks", client, taskBody({ spec: unknown }));
      expect(created.status).toBe(400);
    }
  });

  it.each([
    ["correct", ["1", "22"], true],
    ["wrong", ["1"], false],
  ])(
    "checks a %s result for a task stored before versions existed",
    async (_name, found, matches) => {
      const { id, key } = await assignedTask();
      await h.db.query("update tasks set spec = spec - 'version' where id = $1", [id]);
      const submitted = await submit(id, key, found);
      expect(submitted.status).toBe(201);
      expect(submitted.body.verification.matches).toBe(matches);
    },
    30_000,
  );

  it("refuses a submission for a stored version that is not registered", async () => {
    const { id, key } = await assignedTask();
    await h.db.query(`update tasks set spec = spec || '{"version": 9}' where id = $1`, [id]);
    const submitted = await submit(id, key, ["1", "22"]);
    expect(submitted.status).toBe(400);
    expect(submitted.body.error.message).toContain("unsupported task type regex-extract version 9");
    const { rows } = await h.db.query("select 1 from submissions where task_id = $1", [id]);
    expect(rows).toHaveLength(0);
  }, 30_000);
});
