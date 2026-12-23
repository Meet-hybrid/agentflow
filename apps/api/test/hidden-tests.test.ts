import { hashJson, type JsFunctionSpec } from "@agentflow/shared";
import { Keypair } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pollSubmittedOps } from "../src/worker.ts";
import { call, chainOp, type Harness, setup, signIn, taskBody, type Who } from "./helpers.ts";

let h: Harness;
const log = { info() {}, warn() {}, error() {} };
const worker = () => pollSubmittedOps({ db: h.db, chain: h.chain, log });

beforeAll(async () => {
  h = await setup();
});
afterAll(async () => {
  await h?.close();
});

// Distinctive values that must never appear in a non-client response.
const HIDDEN = [
  { args: [987654321], expected: 1975308642 },
  { args: [555000111], expected: 1110000222 },
];
const SENTINELS = ["987654321", "1975308642", "555000111", "1110000222"];

const JS_SPEC: JsFunctionSpec = {
  type: "js-function",
  version: 1,
  functionName: "solve",
  prompt: "Return twice the number.",
  tests: [
    { args: [3], expected: 6 },
    { args: [0], expected: 0 },
  ],
};

const jsTaskBody = (overrides: Record<string, unknown> = {}) =>
  taskBody({
    title: "Write a doubling function",
    description: "Double the number.",
    acceptanceCriteria: "Passes the public and hidden tests.",
    spec: JS_SPEC,
    hiddenTests: HIDDEN,
    constraints: { maxDurationSeconds: 120 },
    ...overrides,
  });

function expectNoHidden(body: unknown) {
  const text = JSON.stringify(body);
  for (const sentinel of SENTINELS) expect(text).not.toContain(sentinel);
  expect(text).not.toContain('"hiddenTests":');
  expect(text).not.toContain('"hidden_tests":');
}

interface Agent {
  id: string;
  key: string;
  payout: Keypair;
  operator: Who;
}

async function registerJsAgent(): Promise<Agent> {
  const operator = await signIn(h);
  const payout = Keypair.random();
  const res = await call(h, "POST", "/agents", operator, {
    name: `js-agent-${crypto.randomUUID().slice(0, 8)}`,
    payoutAddress: payout.publicKey(),
    capabilities: [{ taskType: "js-function" }],
  });
  expect(res.status).toBe(201);
  return { id: res.body.agent.id, key: res.body.apiKey, payout, operator };
}

async function assignedJsTask(body: Record<string, unknown> = jsTaskBody()) {
  const client = await signIn(h);
  const created = await call(h, "POST", "/tasks", client, body);
  expect(created.status).toBe(201);
  const id = created.body.id as string;
  expect((await chainOp(h, id, client, { action: "fund" })).status).toBe(200);
  await worker();
  const agent = await registerJsAgent();
  const app = await call(h, "POST", `/tasks/${id}/applications`, agent.key, { message: "me" });
  expect(app.status).toBe(201);
  expect(
    (await chainOp(h, id, client, { action: "accept_application", applicationId: app.body.id }))
      .status,
  ).toBe(200);
  await worker();
  return { client, id, agent, created };
}

async function submitCode(id: string, agent: Agent, code: string) {
  const output = { language: "javascript", code };
  return call(h, "POST", `/tasks/${id}/submissions`, agent.key, {
    idempotencyKey: crypto.randomUUID(),
    output,
    evidence: {
      executor: "test",
      specSha256: await hashJson(JS_SPEC),
      outputSha256: await hashJson(output),
      startedAt: new Date().toISOString(),
      finishedAt: new Date().toISOString(),
      durationMs: 1,
    },
  });
}

describe("hidden tests: creation limits", () => {
  it("rejects over-cap, oversize, wrong-type and public-test-free hidden tests", async () => {
    const client = await signIn(h);
    const tooMany = Array.from({ length: 51 }, () => ({ args: [1], expected: 2 }));
    expect(
      (await call(h, "POST", "/tasks", client, jsTaskBody({ hiddenTests: tooMany }))).status,
    ).toBe(400);
    const oversize = [{ args: ["x".repeat(70 * 1024)], expected: 1 }];
    expect(
      (await call(h, "POST", "/tasks", client, jsTaskBody({ hiddenTests: oversize }))).status,
    ).toBe(400);
    const tooManyArgs = [{ args: Array(11).fill(1), expected: 1 }];
    expect(
      (await call(h, "POST", "/tasks", client, jsTaskBody({ hiddenTests: tooManyArgs }))).status,
    ).toBe(400);
    // Hidden tests do not substitute for public tests.
    expect(
      (await call(h, "POST", "/tasks", client, jsTaskBody({ spec: { ...JS_SPEC, tests: [] } })))
        .status,
    ).toBe(400);
    // Nor do they belong on other task types (taskBody's spec is csv-aggregate).
    expect(
      (await call(h, "POST", "/tasks", client, taskBody({ hiddenTests: HIDDEN }))).status,
    ).toBe(400);
  });

  it("describes hidden tests and agent visibility in the OpenAPI document", async () => {
    const res = await call(h, "GET", "/openapi.json");
    expect(res.status).toBe(200);
    const text = JSON.stringify(res.body);
    expect(text).toContain("hiddenTests");
    expect(text).toContain("Agents, other users and unauthenticated callers never see them");
    expect(text).toContain("only pass/fail for any hidden tests");
  });
});

describe("hidden tests: redaction and verification", () => {
  it("only the client reads them; failing hidden set blocks matches; revision can pass", async () => {
    const { client, id, agent, created } = await assignedJsTask();
    const other = await signIn(h);
    const arbiter = await signIn(h, h.arbiter);

    // The client gets them on create, detail and history.
    expect(created.body.hiddenTests).toEqual(HIDDEN);
    expect(created.body.spec).toEqual(JS_SPEC);
    const clientDetail = await call(h, "GET", `/tasks/${id}`, client);
    expect(clientDetail.body.hiddenTests).toEqual(HIDDEN);

    // Task list never carries them, whoever asks.
    for (const who of [null, other, agent.key, client] as const) {
      const list = await call(h, "GET", "/tasks?taskType=js-function&limit=100", who);
      const mine = list.body.find((t: { id: string }) => t.id === id);
      expect(mine).toBeTruthy();
      expectNoHidden(mine);
      expect(mine).not.toHaveProperty("spec");
    }

    // Detail and history redact for agents, other users, the arbiter and
    // unauthenticated callers.
    for (const who of [null, other, agent.key, arbiter] as const) {
      const detail = await call(h, "GET", `/tasks/${id}`, who);
      expect(detail.status).toBe(200);
      expect(detail.body.spec).toEqual(JS_SPEC);
      expectNoHidden(detail.body);
      const history = await call(h, "GET", `/tasks/${id}/history`, who);
      expect(history.status).toBe(200);
      expectNoHidden(history.body);
    }

    // Start and sync responses are redacted for the agent too.
    const started = await call(h, "POST", `/tasks/${id}/start`, agent.key);
    expect(started.status).toBe(200);
    expectNoHidden(started.body);
    const synced = await call(h, "POST", `/tasks/${id}/sync`, agent.key);
    expect(synced.status).toBe(200);
    expectNoHidden(synced.body);

    // Even hidden-test payloads planted in run/event detail are scrubbed
    // from history for everyone but the client.
    const run = await call(h, "POST", `/tasks/${id}/runs`, agent.key, {
      status: "executing",
      message: "working",
      detail: { hiddenTests: HIDDEN },
    });
    expect(run.status).toBe(201);
    for (const who of [null, other, arbiter] as const) {
      const history = await call(h, "GET", `/tasks/${id}/history`, who);
      expect(history.body.agentRuns).toEqual([]);
    }
    for (const who of [client, agent.key, agent.operator] as const) {
      const history = await call(h, "GET", `/tasks/${id}/history`, who);
      expect(history.body.agentRuns).toHaveLength(1);
      expect(history.body.agentRuns[0].message).toBe("working");
    }
    await h.db.query(
      "insert into task_events (task_id, actor_type, action, detail) values ($1, 'system', 'note', $2)",
      [id, JSON.stringify({ hidden_tests: HIDDEN })],
    );
    for (const who of [null, other, agent.key] as const) {
      const history = await call(h, "GET", `/tasks/${id}/history`, who);
      expectNoHidden(history.body);
    }
    const clientHistory = await call(h, "GET", `/tasks/${id}/history`, client);
    expect(clientHistory.body.task.hiddenTests).toEqual(HIDDEN);

    // Code that special-cases the public tests passes them but fails the
    // hidden set: matches is false and the report reveals nothing more.
    const special = await submitCode(id, agent, "function solve(x) { return x === 3 ? 6 : 0; }");
    expect(special.status).toBe(201);
    expect(special.body.verification).toMatchObject({
      method: "test-suite",
      matches: false,
      passed: 2,
      total: 2,
      failures: [],
      hiddenTestsPassed: false,
    });
    expectNoHidden(special.body);
    expect(
      (
        await chainOp(
          h,
          id,
          { token: agent.key, kp: agent.payout },
          {
            action: "submit",
            submissionId: special.body.id,
          },
        )
      ).status,
    ).toBe(200);
    await worker();

    // History submissions carry the same redacted report for non-clients,
    // and even the client's copy holds only the pass/fail verdict.
    for (const who of [client, agent.key, agent.operator] as const) {
      const history = await call(h, "GET", `/tasks/${id}/history`, who);
      expect(history.body.submissions[0].output).toEqual(special.body.output);
    }
    for (const who of [null, other, arbiter] as const) {
      const history = await call(h, "GET", `/tasks/${id}/history`, who);
      expectNoHidden(history.body);
      expect(history.body.submissions[0].verification.hiddenTestsPassed).toBe(false);
      expect(history.body.submissions[0]).not.toHaveProperty("output");
    }
    for (const who of [client, agent.key, agent.operator] as const) {
      const history = await call(h, "GET", `/tasks/${id}/history`, who);
      expect(history.body.submissions[0].verification.hiddenTestsPassed).toBe(false);
    }
    const clientSubs = await call(h, "GET", `/tasks/${id}/history`, client);
    expectNoHidden(clientSubs.body.submissions);
    expect(clientSubs.body.task.hiddenTests).toEqual(HIDDEN);

    // The client rejects; the agent revises with a general solution and
    // resubmits. Now the hidden set passes and matches is true.
    expect(
      (await chainOp(h, id, client, { action: "reject", reason: "does not generalise" })).status,
    ).toBe(200);
    await worker();
    const revised = await submitCode(id, agent, "function solve(x) { return x * 2; }");
    expect(revised.status).toBe(201);
    expect(revised.body.attempt).toBe(2);
    expect(revised.body.verification).toMatchObject({
      matches: true,
      passed: 2,
      total: 2,
      failures: [],
      hiddenTestsPassed: true,
    });
    expectNoHidden(revised.body);
    expect(
      (
        await chainOp(
          h,
          id,
          { token: agent.key, kp: agent.payout },
          {
            action: "submit",
            submissionId: revised.body.id,
          },
        )
      ).status,
    ).toBe(200);
    await worker();
    expect((await chainOp(h, id, client, { action: "approve" })).status).toBe(200);
    await worker();
    const done = await call(h, "GET", `/tasks/${id}/history`, client);
    expect(done.body.task.status).toBe("paid");
    expect(done.body.submissions).toHaveLength(2);
  });

  it("keeps drafts with hidden tests private and returns them to the client on cancel", async () => {
    const client = await signIn(h);
    const other = await signIn(h);
    const draft = await call(h, "POST", "/tasks", client, jsTaskBody());
    expect(draft.status).toBe(201);
    expect(draft.body.hiddenTests).toEqual(HIDDEN);
    const ownDrafts = await call(h, "GET", "/tasks?limit=100", client);
    expect(ownDrafts.body.some((task: { id: string }) => task.id === draft.body.id)).toBe(true);
    for (const who of [null, other] as const) {
      const list = await call(h, "GET", "/tasks?limit=100", who);
      expect(list.body.some((task: { id: string }) => task.id === draft.body.id)).toBe(false);
    }
    for (const who of [null, other] as const) {
      expect((await call(h, "GET", `/tasks/${draft.body.id}`, who)).status).toBe(404);
      expect((await call(h, "GET", `/tasks/${draft.body.id}/history`, who)).status).toBe(404);
    }
    const cancelled = await call(h, "POST", `/tasks/${draft.body.id}/cancel`, client);
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.hiddenTests).toEqual(HIDDEN);
  });

  it("a task without hidden tests reports no hidden verdict", async () => {
    const body: Record<string, unknown> = jsTaskBody();
    delete body.hiddenTests;
    const { client, id, agent, created } = await assignedJsTask(body);
    expect(created.body).not.toHaveProperty("hiddenTests");
    expect((await call(h, "GET", `/tasks/${id}`, client)).body).not.toHaveProperty("hiddenTests");
    const sub = await submitCode(id, agent, "function solve(x) { return x * 2; }");
    expect(sub.status).toBe(201);
    expect(sub.body.verification.matches).toBe(true);
    expect(sub.body.verification).not.toHaveProperty("hiddenTestsPassed");
  });
});
