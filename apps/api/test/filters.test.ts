import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call, type Harness, setup, signIn, taskBody } from "./helpers.ts";

let h: Harness;
const ids: Record<string, string> = {};

beforeAll(async () => {
  h = await setup();
  const client = await signIn(h);
  const seed: [string, string, string, string, string][] = [
    // name, status, task_type, amount (base units, 7 decimals), category
    ["a", "open", "csv-aggregate", "50000000", "data"], // 5 XLM
    ["b", "open", "js-function", "200000000", "coding"], // 20 XLM
    ["c", "paid", "csv-aggregate", "100000000", "data"], // 10 XLM
    ["d", "disputed", "js-function", "30000000", "writing"], // 3 XLM
  ];
  for (const [name, status, type, amount, category] of seed) {
    const res = await call(
      h,
      "POST",
      "/tasks",
      client,
      taskBody({ title: `Filter task ${name}`, category }),
    );
    expect(res.status).toBe(201);
    expect(res.body.category).toBe(category);
    ids[name] = res.body.id;
    await h.db.query(
      "update tasks set status=$2, task_type=$3, amount=$4, category=$5 where id=$1",
      [res.body.id, status, type, amount, category],
    );
  }
});
afterAll(() => h.close());

const list = async (qs: string) => {
  const res = await call(h, "GET", `/tasks?${qs}`);
  return {
    status: res.status,
    body: res.body,
    got: (Array.isArray(res.body) ? res.body : []).map((t: { id: string }) => t.id).sort(),
  };
};

describe("task filters (#86)", () => {
  it("filters by one status, several statuses and comma list", async () => {
    expect((await list("status=open")).got).toEqual([ids.a, ids.b].sort());
    expect((await list("status=open&status=paid")).got).toEqual([ids.a, ids.b, ids.c].sort());
    expect((await list("status=paid,disputed")).got).toEqual([ids.c, ids.d].sort());
  });
  it("filters by type and reward range, combined", async () => {
    expect((await list("taskType=js-function")).got).toEqual([ids.b, ids.d].sort());
    expect((await list("minReward=6")).got).toEqual([ids.b, ids.c].sort());
    expect((await list("maxReward=10")).got).toEqual([ids.a, ids.c, ids.d].sort());
    expect((await list("status=open&taskType=csv-aggregate&minReward=1&maxReward=10")).got).toEqual(
      [ids.a],
    );
    expect((await list("status=open&minReward=100")).got).toEqual([]);
  });
  it("filters by one category, several categories and combines with other facets", async () => {
    expect((await list("category=data")).got).toEqual([ids.a, ids.c].sort());
    expect((await list("category=coding")).got).toEqual([ids.b]);
    expect((await list("category=data&category=writing")).got).toEqual(
      [ids.a, ids.c, ids.d].sort(),
    );
    expect((await list("category=data,writing")).got).toEqual([ids.a, ids.c, ids.d].sort());
    expect(
      (await list("category=data&status=open&taskType=csv-aggregate&minReward=4")).got,
    ).toEqual([ids.a]);
    expect((await list("category=data&status=disputed")).got).toEqual([]);
    expect((await list("category=unknown")).got).toEqual([]);
  });
  it("rejects invalid filter values with the error shape", async () => {
    for (const qs of [
      "status=nope",
      "taskType=nope",
      "minReward=-1",
      "maxReward=abc",
      "minReward=10&maxReward=5",
      `category=${"x".repeat(51)}`,
    ]) {
      const res = await list(qs);
      expect(res.status, qs).toBe(400);
      expect(res.body.error.code).toBe("BAD_REQUEST");
    }
  });
  it("documents the parameters in OpenAPI", async () => {
    const res = await call(h, "GET", "/openapi.json");
    const names = res.body.paths["/tasks"].get.parameters.map((p: { name: string }) => p.name);
    expect(names).toEqual(
      expect.arrayContaining(["status", "taskType", "category", "minReward", "maxReward"]),
    );
  });
});
