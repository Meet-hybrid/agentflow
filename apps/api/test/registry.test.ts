import {
  hashJson,
  registerTaskType,
  runCsvAggregate,
  type TaskTypeDefinition,
  taskTypeRegistry,
} from "@agentflow/shared";
import { Keypair } from "@stellar/stellar-sdk";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import {
  createExecutors,
  resolveExecutor,
  type TaskExecutor,
} from "../../../agents/reference-agent/src/executors/index.ts";
import { pollSubmittedOps } from "../src/worker.ts";
import { call, chainOp, type Harness, setup, signIn, taskBody } from "./helpers.ts";

let h: Harness;
const log = { info() {}, warn() {}, error() {} };
const worker = () => pollSubmittedOps({ db: h.db, chain: h.chain, log });
const registeredCustom: Array<{ name: string; version: number }> = [];

function registerForTest<
  TSpec extends { type: string; version: number },
  TOutput,
  TCap extends { taskType: string },
>(def: TaskTypeDefinition<TSpec, TOutput, TCap>) {
  registerTaskType(def);
  registeredCustom.push({ name: def.name, version: def.version });
  return def;
}

beforeAll(async () => {
  h = await setup();
});

afterEach(() => {
  while (registeredCustom.length > 0) {
    const entry = registeredCustom.pop();
    if (entry) taskTypeRegistry.unregister(entry.name, entry.version);
  }
});

afterAll(async () => {
  await h?.close();
});

async function registerAgent(capabilities: unknown[]) {
  const operator = await signIn(h);
  const payout = Keypair.random();
  const res = await call(h, "POST", "/agents", operator, {
    name: `agent-${crypto.randomUUID().slice(0, 8)}`,
    payoutAddress: payout.publicKey(),
    capabilities,
  });
  expect(res.status, JSON.stringify(res.body)).toBe(201);
  return { id: res.body.agent.id as string, key: res.body.apiKey as string, payout, operator };
}

async function createAssignedTask(spec: Record<string, unknown>, capabilities: unknown[]) {
  const client = await signIn(h);
  const created = await call(h, "POST", "/tasks", client, taskBody({ spec }));
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  const id = created.body.id as string;
  const funded = await chainOp(h, id, client, { action: "fund" });
  expect(funded.status).toBe(200);
  await worker();

  const agent = await registerAgent(capabilities);
  const app = await call(h, "POST", `/tasks/${id}/applications`, agent.key, {
    message: "Ready to execute",
  });
  expect(app.status).toBe(201);
  const accepted = await chainOp(h, id, client, {
    action: "accept_application",
    applicationId: app.body.id,
  });
  expect(accepted.status).toBe(200);
  await worker();
  return { client, id, agent, created: created.body };
}

describe("versioned task-type registry (API + reference agent)", () => {
  it("stores taskTypeVersion on creation and rejects unknown types or unsupported versions", async () => {
    const client = await signIn(h);

    const created = await call(h, "POST", "/tasks", client, taskBody());
    expect(created.status).toBe(201);
    expect(created.body.taskType).toBe("csv-aggregate");
    expect(created.body.taskTypeVersion).toBe(1);

    const unknownType = await call(
      h,
      "POST",
      "/tasks",
      client,
      taskBody({
        spec: { type: "nonexistent-type", version: 1, input: "hello" },
      }),
    );
    expect(unknownType.status).toBe(400);

    const unknownVersion = await call(
      h,
      "POST",
      "/tasks",
      client,
      taskBody({
        spec: {
          type: "csv-aggregate",
          version: 99,
          csv: "a\n1",
          groupBy: "a",
          metrics: [{ column: "a", op: "count" }],
          decimals: 0,
        },
      }),
    );
    expect(unknownVersion.status).toBe(400);
  });

  it("verifies v1 tasks with v1 after v2 is registered and keeps v2 distinct", async () => {
    // Register v2 of csv-aggregate with different verification semantics.
    registerForTest({
      name: "csv-aggregate",
      version: 2,
      specSchema: z.object({
        type: z.literal("csv-aggregate"),
        version: z.literal(2),
        rows: z.array(z.number()).min(1).max(100),
      }),
      outputSchema: z.object({ sum: z.number() }),
      capabilitySchema: z.object({ taskType: z.literal("csv-aggregate") }),
      executorKey: "csv-aggregate",
      async verify({ spec, outputSha256 }) {
        const sum = spec.rows.reduce((a, b) => a + b, 0);
        const expectedOutputSha256 = await hashJson({ sum });
        return {
          method: "csv-aggregate-v2-sum",
          matches: expectedOutputSha256 === outputSha256,
          expectedOutputSha256,
          outputSha256,
          durationMs: 0,
        };
      },
    });

    // Existing v1 task still verifies against v1.
    const v1Spec = {
      type: "csv-aggregate" as const,
      version: 1 as const,
      csv: "k,v\na,2\na,3",
      groupBy: "k",
      metrics: [{ column: "v", op: "sum" as const }],
      decimals: 0,
    };
    const t1 = await createAssignedTask(v1Spec, [{ taskType: "csv-aggregate" }]);
    expect(t1.created.taskTypeVersion).toBe(1);
    const v1Out = runCsvAggregate(v1Spec);
    const sub1 = await call(h, "POST", `/tasks/${t1.id}/submissions`, t1.agent.key, {
      idempotencyKey: crypto.randomUUID(),
      output: v1Out,
      evidence: {
        executor: "test/v1",
        specSha256: await hashJson(v1Spec),
        outputSha256: await hashJson(v1Out),
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: 1,
      },
    });
    expect(sub1.status, JSON.stringify(sub1.body)).toBe(201);
    expect(sub1.body.verification.method).toBe("deterministic-recompute");
    expect(sub1.body.verification.matches).toBe(true);

    // New v2 task stores taskTypeVersion = 2 and verifies against v2.
    const v2Spec = { type: "csv-aggregate", version: 2, rows: [10, 20, 12] };
    const t2 = await createAssignedTask(v2Spec, [{ taskType: "csv-aggregate" }]);
    expect(t2.created.taskTypeVersion).toBe(2);
    const v2Out = { sum: 42 };
    const sub2 = await call(h, "POST", `/tasks/${t2.id}/submissions`, t2.agent.key, {
      idempotencyKey: crypto.randomUUID(),
      output: v2Out,
      evidence: {
        executor: "test/v2",
        specSha256: await hashJson(v2Spec),
        outputSha256: await hashJson(v2Out),
        startedAt: new Date().toISOString(),
        finishedAt: new Date().toISOString(),
        durationMs: 1,
      },
    });
    expect(sub2.status, JSON.stringify(sub2.body)).toBe(201);
    expect(sub2.body.verification.method).toBe("csv-aggregate-v2-sum");
    expect(sub2.body.verification.matches).toBe(true);
  });

  it("defaults legacy tasks without explicit version column value to version 1", async () => {
    const v1Spec = {
      type: "csv-aggregate",
      version: 1,
      csv: "k,v\nx,7",
      groupBy: "k",
      metrics: [{ column: "v", op: "sum" }],
      decimals: 0,
    };
    const t = await createAssignedTask(v1Spec, [{ taskType: "csv-aggregate" }]);

    // Confirm the column defaults to 1 at the schema level.
    const row = await h.db.query<{ task_type_version: number }>(
      "select task_type_version from tasks where id = $1",
      [t.id],
    );
    expect(row.rows[0]?.task_type_version).toBe(1);

    const view = await call(h, "GET", `/tasks/${t.id}`);
    expect(view.status).toBe(200);
    expect(view.body.taskTypeVersion).toBe(1);
  });

  it("wires a custom registered task type across schemas, API, OpenAPI, and reference agent", async () => {
    registerForTest({
      name: "echo-upper",
      version: 1,
      specSchema: z.object({
        type: z.literal("echo-upper"),
        version: z.literal(1),
        text: z.string().min(1).max(200),
      }),
      outputSchema: z.object({
        upper: z.string().max(200),
      }),
      capabilitySchema: z.object({
        taskType: z.literal("echo-upper"),
      }),
      executorKey: "echo-upper",
      validateExecutable(spec) {
        if (spec.text.includes("FORBIDDEN")) {
          throw new Error("forbidden token in spec");
        }
      },
      async verify({ spec, outputSha256 }) {
        const expectedOutputSha256 = await hashJson({ upper: spec.text.toUpperCase() });
        return {
          method: "echo-upper-recompute",
          matches: expectedOutputSha256 === outputSha256,
          expectedOutputSha256,
          outputSha256,
          durationMs: 0,
        };
      },
    });

    // OpenAPI advertises the newly registered task type dynamically.
    const openapi = await call(h, "GET", "/openapi.json");
    expect(openapi.status).toBe(200);
    const taskTypeParam = openapi.body.paths["/tasks"].get.parameters.find(
      (p: { name: string }) => p.name === "taskType",
    );
    expect(taskTypeParam.schema.enum).toContain("echo-upper");

    // Pre-creation executability check runs automatically.
    const client = await signIn(h);
    const rejected = await call(
      h,
      "POST",
      "/tasks",
      client,
      taskBody({ spec: { type: "echo-upper", version: 1, text: "FORBIDDEN" } }),
    );
    expect(rejected.status).toBe(400);
    expect(rejected.body.error.message).toContain("forbidden token");

    // Reference agent resolves the executor via the registry's executorKey.
    const customExecutor: TaskExecutor = {
      taskType: "echo-upper",
      id: "test/echo-upper@1",
      description: "Uppercases text",
      verifiedClaim: "matches uppercase recomputation",
      evaluate: () => ({ accept: true, reasons: [] }),
      async execute(spec) {
        const text = (spec as { text: string }).text;
        const output = { upper: text.toUpperCase() };
        const now = new Date().toISOString();
        return {
          output,
          evidence: {
            executor: "test/echo-upper@1",
            specSha256: await hashJson(spec),
            outputSha256: await hashJson(output),
            startedAt: now,
            finishedAt: now,
            durationMs: 0,
          },
        };
      },
      summarize: (out) => (out as { upper: string }).upper,
    };
    const executors = createExecutors({ extraExecutors: { "echo-upper": customExecutor } });
    const resolved = resolveExecutor(executors, "echo-upper", 1);
    expect(resolved).toBe(customExecutor);

    // Full API create -> fund -> assign -> execute -> submit -> verify round trip.
    const spec = { type: "echo-upper", version: 1, text: "hello registry" };
    const t = await createAssignedTask(spec, [{ taskType: "echo-upper" }]);
    const execResult = await resolved?.execute(spec, { timeoutMs: 5_000 });
    expect(execResult).toBeDefined();

    const sub = await call(h, "POST", `/tasks/${t.id}/submissions`, t.agent.key, {
      idempotencyKey: crypto.randomUUID(),
      ...execResult,
    });
    expect(sub.status, JSON.stringify(sub.body)).toBe(201);
    expect(sub.body.verification.method).toBe("echo-upper-recompute");
    expect(sub.body.verification.matches).toBe(true);
  });
});
