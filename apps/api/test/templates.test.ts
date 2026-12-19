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
    const retagged = await call(h, "PATCH", `/templates/${id}`, me, { category: "coding" });
    expect(retagged.body.category).toBe("coding");
    expect(retagged.body.title).toBe("Renamed template");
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
      { ...body, deadlineLengthSeconds: 60 },
      { ...body, category: "x".repeat(51) },
    ]) {
      expect((await call(h, "POST", "/templates", me, bad)).status).toBe(400);
    }
    const doc = await call(h, "GET", "/openapi.json");
    expect(doc.body.paths["/templates"].post).toBeTruthy();
    expect(doc.body.paths["/templates/{id}"].patch).toBeTruthy();
  });
});
