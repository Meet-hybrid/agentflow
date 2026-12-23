import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { call, type Harness, setup, signIn, taskBody } from "./helpers.ts";

let h: Harness;
let owner: Awaited<ReturnType<typeof signIn>>;
let other: Awaited<ReturnType<typeof signIn>>;
let taskId: string;

beforeEach(async () => {
  h = await setup();
  owner = await signIn(h);
  other = await signIn(h);
  const created = await call(h, "POST", "/tasks", owner, taskBody());
  expect(created.status).toBe(201);
  taskId = created.body.id;
});

afterEach(async () => h.close());

describe("editable task drafts (#130)", () => {
  it("merges partial fields and checks updatedAt before writing", async () => {
    const original = await call(h, "GET", `/tasks/${taskId}`, owner);
    const saved = await call(h, "PATCH", `/tasks/${taskId}`, owner, {
      updatedAt: original.body.updatedAt,
      title: "A safely edited draft",
    });
    expect(saved.status).toBe(200);
    expect(saved.body.title).toBe("A safely edited draft");
    expect(saved.body.description).toBe(original.body.description);
    expect(saved.body.updatedAt).not.toBe(original.body.updatedAt);

    const stale = await call(h, "PATCH", `/tasks/${taskId}`, owner, {
      updatedAt: original.body.updatedAt,
      title: "Must not overwrite",
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe("DRAFT_STALE");
    expect((await call(h, "GET", `/tasks/${taskId}`, owner)).body.title).toBe(
      "A safely edited draft",
    );
    expect(
      (await h.db.query("select count(*)::int as count from chain_ops where task_id=$1", [taskId]))
        .rows[0].count,
    ).toBe(0);
  });

  it("keeps the run-time limit and visibility when other fields are edited", async () => {
    const created = await call(
      h,
      "POST",
      "/tasks",
      owner,
      taskBody({ constraints: { maxDurationSeconds: 120 }, isPrivate: true }),
    );
    const saved = await call(h, "PATCH", `/tasks/${created.body.id}`, owner, {
      updatedAt: created.body.updatedAt,
      title: "Only the title changed",
      isPrivate: false,
    });
    expect(saved.status).toBe(200);
    expect(saved.body.constraints.maxDurationSeconds).toBe(120);
    const { rows } = await h.db.query("select is_private from tasks where id=$1", [
      created.body.id,
    ]);
    expect(rows[0].is_private).toBe(true);
  });

  it("removes hidden tests with an empty list, also when the task type changes", async () => {
    const spec = {
      type: "js-function",
      version: 1,
      functionName: "solve",
      prompt: "Return the input.",
      tests: [{ args: [1], expected: 1 }],
    };
    const created = await call(
      h,
      "POST",
      "/tasks",
      owner,
      taskBody({ spec, hiddenTests: [{ args: [2], expected: 2 }] }),
    );
    expect(created.status).toBe(201);
    const saved = await call(h, "PATCH", `/tasks/${created.body.id}`, owner, {
      updatedAt: created.body.updatedAt,
      spec: taskBody().spec,
      hiddenTests: [],
    });
    expect(saved.status).toBe(200);
    expect(saved.body.taskType).toBe("csv-aggregate");
    expect(saved.body.hiddenTests).toBeUndefined();
  });

  it("validates the full merged draft and never partially writes invalid fields", async () => {
    const original = await call(h, "GET", `/tasks/${taskId}`, owner);
    const invalid = await call(h, "PATCH", `/tasks/${taskId}`, owner, {
      updatedAt: original.body.updatedAt,
      title: "Changed title",
      reward: { asset: "XLM", amount: "1.00000001" },
    });
    expect(invalid.status).toBe(400);
    expect((await call(h, "GET", `/tasks/${taskId}`, owner)).body.title).toBe(original.body.title);
  });

  it("protects draft reads and updates by owner and draft state", async () => {
    expect((await call(h, "GET", `/tasks/${taskId}`, other)).status).toBe(404);
    const otherUpdate = await call(h, "PATCH", `/tasks/${taskId}`, other, {
      updatedAt: new Date().toISOString(),
      title: "Must not be saved",
    });
    expect(otherUpdate.status).toBe(404);

    const loaded = await call(h, "GET", `/tasks/${taskId}`, owner);
    await h.db.query("update tasks set status='open' where id=$1", [taskId]);
    const closedDraft = await call(h, "PATCH", `/tasks/${taskId}`, owner, {
      updatedAt: loaded.body.updatedAt,
      title: "Must not be saved",
    });
    expect(closedDraft.status).toBe(409);
  });

  it("documents PATCH and leaves cancel to the existing action", async () => {
    const openapi = await call(h, "GET", "/openapi.json");
    expect(openapi.body.paths["/tasks/{id}"].patch.requestBody).toBeDefined();
    expect((await call(h, "POST", `/tasks/${taskId}/cancel`, owner)).status).toBe(200);
  });
});
