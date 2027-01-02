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

const SLOW = { schema: { type: "string", pattern: "^(a|a)*b$" }, documents: ["a".repeat(60)] };
const spec = (overrides: Record<string, unknown> = {}) => ({
  type: "json-schema-validate",
  version: 1,
  schema: { type: "integer" },
  documents: [1, "1"],
  ...overrides,
});

describe("json-schema-validate tasks", () => {
  it("refuses invalid and slow schemas on create and edit without blocking the API", async () => {
    const client = await signIn(h);
    const create = (s: object) => call(h, "POST", "/tasks", client, taskBody({ spec: s }));
    const bad = await create(spec({ schema: { type: "nonsense" } }));
    expect(bad.status).toBe(400);
    expect(bad.body.error.message).toContain("invalid JSON Schema");

    // The API keeps answering while the slow schema runs in its own process.
    let slowDone = false;
    const pending = create(spec(SLOW)).finally(() => {
      slowDone = true;
    });
    await new Promise((r) => setTimeout(r, 500));
    expect((await call(h, "GET", "/config")).status).toBe(200);
    expect(slowDone).toBe(false);
    const slow = await pending;
    expect(slow.status).toBe(400);
    expect(slow.body.error.message).toContain("time limit exceeded");

    const draft = await create(spec());
    expect(draft.status).toBe(201);
    const current = await call(h, "GET", `/tasks/${draft.body.id}`, client);
    const edited = await call(h, "PATCH", `/tasks/${draft.body.id}`, client, {
      updatedAt: current.body.updatedAt,
      spec: spec(SLOW),
    });
    expect(edited.status).toBe(400);
    expect(edited.body.error.message).toContain("time limit exceeded");
  }, 60_000);

  it.each([
    ["correct", [true, false], true],
    ["wrong", [true, true], false],
  ])(
    "verifies %s results by recomputing them",
    async (_name, valid, matches) => {
      const client = await signIn(h);
      const created = await call(h, "POST", "/tasks", client, taskBody({ spec: spec() }));
      expect(created.status).toBe(201);
      const id = created.body.id as string;
      await chainOp(h, id, client, { action: "fund" });
      await worker();
      const operator = await signIn(h);
      const payout = Keypair.random();
      const agent = await call(h, "POST", "/agents", operator, {
        name: "schema-agent",
        payoutAddress: payout.publicKey(),
        capabilities: [{ taskType: "json-schema-validate" }],
      });
      const key = agent.body.apiKey as string;
      const applied = await call(h, "POST", `/tasks/${id}/applications`, key, { message: "ok" });
      await chainOp(h, id, client, {
        action: "accept_application",
        applicationId: applied.body.id,
      });
      await worker();
      const output = { results: valid.map((v, index) => ({ index, valid: v })) };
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
      expect(submitted.body.verification.matches).toBe(matches);
    },
    30_000,
  );
});
