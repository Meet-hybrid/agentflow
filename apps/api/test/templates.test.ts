import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call, type Harness, SPEC, setup, signIn } from "./helpers.ts";

let h: Harness;
const body = {
  title: "Weekly sales aggregate",
  description: "Sum and count sales amounts per region.",
  acceptanceCriteria: "Output matches a deterministic recomputation.",
  category: "data",
  spec: SPEC,
  reward: { asset: "XLM", amount: "12.5" },
  deadlineLengthSeconds: 3 * 86_400,
};
beforeAll(async () => {
  h = await setup();
});
afterAll(() => h.close());

describe("task templates (#92)", () => {
  it("creates, lists, reads, updates and deletes own templates", async () => {
    const me = await signIn(h);
    const created = await call(h, "POST", "/templates", me, body);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      title: body.title,
      category: "data",
      taskType: "csv-aggregate",
      deadlineLengthSeconds: 259200,
    });
    const id = created.body.id;
    expect((await call(h, "GET", "/templates", me)).body).toHaveLength(1);
    expect((await call(h, "GET", `/templates/${id}`, me)).body.id).toBe(id);
    const updated = await call(h, "PATCH", `/templates/${id}`, me, { title: "Renamed template" });
    expect(updated.body.title).toBe("Renamed template");
    expect(updated.body.category).toBe("data");
    expect(updated.body.reward).toEqual(body.reward);
    const instantiated = await call(h, "POST", `/templates/${id}/instantiate`, me, {});
    expect(instantiated.status).toBe(201);
    expect(instantiated.body.title).toBe("Renamed template");
    expect((await call(h, "DELETE", `/templates/${id}`, me)).status).toBe(200);
    expect((await call(h, "GET", `/templates/${id}`, me)).status).toBe(404);
  });
  it("hides templates from other users and anonymous callers", async () => {
    const me = await signIn(h);
    const other = await signIn(h);
    const created = await call(h, "POST", "/templates", me, body);
    const id = created.body.id;
    expect((await call(h, "GET", "/templates", other)).body).toHaveLength(0);
    expect((await call(h, "GET", `/templates/${id}`, other)).status).toBe(404);
    expect(
      (await call(h, "PATCH", `/templates/${id}`, other, { title: "Hijacked title" })).status,
    ).toBe(404);
    expect((await call(h, "DELETE", `/templates/${id}`, other)).status).toBe(404);
    expect((await call(h, "GET", "/templates")).status).toBe(401);
    expect((await call(h, "GET", `/templates/${id}`, me)).body.title).toBe(body.title);
  });
  it("validates with the task-creation schemas", async () => {
    const me = await signIn(h);
    for (const bad of [
      { ...body, title: "x" },
      { ...body, reward: { asset: "XLM", amount: "0" } },
      { ...body, reward: { asset: "NOPE", amount: "1" } },
      { ...body, spec: { type: "csv-aggregate" } },
      { ...body, title: "Invalid {{bad-name}}" },
      { ...body, deadlineLengthSeconds: 60 },
      { ...body, category: "x".repeat(51) },
    ]) {
      expect((await call(h, "POST", "/templates", me, bad)).status).toBe(400);
    }
    const doc = await call(h, "GET", "/openapi.json");
    expect(doc.body.paths["/templates"].post).toBeTruthy();
    expect(doc.body.paths["/templates/{id}"].patch).toBeTruthy();
    expect(doc.body.paths["/templates/{id}/instantiate"].post).toBeTruthy();
  });

  it("substitutes variables and creates a validated draft task", async () => {
    const me = await signIn(h);
    const variableTemplate = {
      ...body,
      title: "Sales for {{region}}",
      description: "Aggregate sales for {{region}}.",
      acceptanceCriteria: "The result includes {{region}}.",
      spec: {
        ...SPEC,
        csv: "region,amount\n{{region}},{{amount}}\n",
        groupBy: "{{groupColumn}}",
        metrics: [{ column: "{{metricColumn}}", op: "sum" as const }],
      },
      reward: { asset: "XLM", amount: "{{reward}}" },
    };
    const created = await call(h, "POST", "/templates", me, variableTemplate);
    expect(created.status).toBe(201);
    expect(created.body.variables).toEqual([
      "amount",
      "groupColumn",
      "metricColumn",
      "region",
      "reward",
    ]);

    const instantiated = await call(h, "POST", `/templates/${created.body.id}/instantiate`, me, {
      variables: {
        region: "eu",
        amount: "12.5",
        groupColumn: "region",
        metricColumn: "amount",
        reward: "2.75",
      },
    });
    expect(instantiated.status).toBe(201);
    expect(instantiated.body).toMatchObject({
      title: "Sales for eu",
      description: "Aggregate sales for eu.",
      acceptanceCriteria: "The result includes eu.",
      spec: {
        csv: "region,amount\neu,12.5\n",
        groupBy: "region",
        metrics: [{ column: "amount", op: "sum" }],
      },
      reward: { asset: "XLM", amount: "2.75" },
      status: "draft",
      client: { address: me.kp.publicKey() },
    });
  });

  it("rejects missing, extra, and invalid variable values", async () => {
    const me = await signIn(h);
    const created = await call(h, "POST", "/templates", me, {
      ...body,
      title: "Sales for {{region}}",
      reward: { asset: "XLM", amount: "{{reward}}" },
    });
    const path = `/templates/${created.body.id}/instantiate`;
    expect((await call(h, "POST", path, me, { variables: { reward: "2" } })).status).toBe(400);
    expect(
      (
        await call(h, "POST", path, me, {
          variables: { region: "eu", reward: "2", unexpected: "x" },
        })
      ).status,
    ).toBe(400);
    expect(
      (await call(h, "POST", path, me, { variables: { region: "eu", reward: "0" } })).status,
    ).toBe(400);
    expect((await call(h, "POST", path, me, {})).status).toBe(400);
  });

  it("creates js-function tasks from templates and preserves owner privacy", async () => {
    const me = await signIn(h);
    const other = await signIn(h);
    const created = await call(h, "POST", "/templates", me, {
      ...body,
      title: "Write {{functionName}}",
      spec: {
        type: "js-function",
        version: 1,
        functionName: "{{functionName}}",
        prompt: "Return {{answer}}.",
        tests: [{ args: [], expected: "{{answer}}" }],
      },
    });
    expect(created.status).toBe(201);
    const path = `/templates/${created.body.id}/instantiate`;
    expect(
      (await call(h, "POST", path, other, { variables: { functionName: "solve", answer: "ok" } }))
        .status,
    ).toBe(404);
    const instantiated = await call(h, "POST", path, me, {
      variables: { functionName: "solve", answer: "ok" },
    });
    expect(instantiated.status).toBe(201);
    expect(instantiated.body.spec).toMatchObject({
      functionName: "solve",
      prompt: "Return ok.",
      tests: [{ expected: "ok" }],
    });
  });
});
