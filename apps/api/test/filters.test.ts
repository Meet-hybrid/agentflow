import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call, type Harness, setup, signIn, taskBody } from "./helpers.ts";

let h: Harness;
const ids: Record<string, string> = {};

beforeAll(async () => {
  h = await setup();
  const client = await signIn(h);
  const seed: [string, string, string, string][] = [
    // name, status, task_type, amount (base units, 7 decimals)
    ["a", "open", "csv-aggregate", "50000000"], // 5 XLM
    ["b", "open", "js-function", "200000000"], // 20 XLM
    ["c", "paid", "csv-aggregate", "100000000"], // 10 XLM
    ["d", "disputed", "js-function", "30000000"], // 3 XLM
  ];
  for (const [name, status, type, amount] of seed) {
    const res = await call(h, "POST", "/tasks", client, taskBody({ title: `Filter task ${name}` }));
    expect(res.status).toBe(201);
    ids[name] = res.body.id;
    await h.db.query("update tasks set status=$2, task_type=$3, amount=$4 where id=$1", [
      res.body.id,
      status,
      type,
      amount,
    ]);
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
  it("rejects invalid filter values with the error shape", async () => {
    for (const qs of [
      "status=nope",
      "taskType=nope",
      "minReward=-1",
      "maxReward=abc",
      "minReward=10&maxReward=5",
    ]) {
      const res = await list(qs);
      expect(res.status, qs).toBe(400);
      expect(res.body.error.code).toBe("BAD_REQUEST");
    }
  });
  it("documents the parameters in OpenAPI", async () => {
    const res = await call(h, "GET", "/openapi.json");
    const params = res.body.paths["/tasks"].get.parameters as {
      name: string;
      schema?: { enum?: string[] };
    }[];
    const names = params.map((p) => p.name);
    expect(names).toEqual(
      expect.arrayContaining(["status", "taskType", "minReward", "maxReward", "sort"]),
    );
    const sortParam = params.find((p) => p.name === "sort");
    expect(sortParam?.schema?.enum).toEqual(["newest", "reward", "deadline"]);
  });
});

describe("task sorting (#185)", () => {
  const orderedIds = async (qs = "") => {
    const res = await call(h, "GET", qs ? `/tasks?${qs}` : "/tasks");
    expect(res.status, qs).toBe(200);
    return (res.body as { id: string }[]).map((t) => t.id);
  };

  it("sorts by newest, reward, and deadline with deterministic id tiebreakers", async () => {
    const t1 = "2026-12-01T10:00:00.000Z";
    const t2 = "2026-12-02T10:00:00.000Z";
    const t3 = "2026-12-03T10:00:00.000Z";
    const d1 = "2027-01-10T00:00:00.000Z";
    const d2 = "2027-01-20T00:00:00.000Z";
    const d3 = "2027-01-30T00:00:00.000Z";

    // Intentionally create ties: a & c share created_at (t2), a & d share deadline (d1),
    // and b & c share amount (200000000) to verify the stable id tiebreaker.
    await h.db.query("update tasks set created_at=$2, amount=$3, deadline=$4 where id=$1", [
      ids.a,
      t2,
      "50000000",
      d1,
    ]);
    await h.db.query("update tasks set created_at=$2, amount=$3, deadline=$4 where id=$1", [
      ids.b,
      t3,
      "200000000",
      d3,
    ]);
    await h.db.query("update tasks set created_at=$2, amount=$3, deadline=$4 where id=$1", [
      ids.c,
      t2,
      "200000000",
      d2,
    ]);
    await h.db.query("update tasks set created_at=$2, amount=$3, deadline=$4 where id=$1", [
      ids.d,
      t1,
      "30000000",
      d1,
    ]);

    const acDesc = [ids.a as string, ids.c as string].sort().reverse();
    const bcDesc = [ids.b as string, ids.c as string].sort().reverse();
    const adAsc = [ids.a as string, ids.d as string].sort();

    // Default matches sort=newest: created_at desc, id desc
    const expectedNewest = [ids.b, ...acDesc, ids.d];
    expect(await orderedIds()).toEqual(expectedNewest);
    expect(await orderedIds("sort=newest")).toEqual(expectedNewest);

    // sort=reward: amount desc, id desc
    expect(await orderedIds("sort=reward")).toEqual([...bcDesc, ids.a, ids.d]);

    // sort=deadline: deadline asc, id asc
    expect(await orderedIds("sort=deadline")).toEqual([...adAsc, ids.c, ids.b]);

    // Combines cleanly with existing filters
    expect(await orderedIds("status=open&sort=reward")).toEqual([ids.b, ids.a]);
    expect(await orderedIds("status=open&sort=deadline")).toEqual([ids.a, ids.b]);
    expect(await orderedIds("taskType=csv-aggregate&sort=reward")).toEqual([ids.c, ids.a]);
  });

  it("rejects an unknown sort value with 400 BAD_REQUEST and field details", async () => {
    const res = await call(h, "GET", "/tasks?sort=oldest");
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe("BAD_REQUEST");
    expect(res.body.error.details).toEqual(
      expect.arrayContaining([expect.objectContaining({ path: "sort" })]),
    );
  });
});
