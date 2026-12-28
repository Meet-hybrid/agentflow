import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call, type Harness, setup, signIn, taskBody, type Who } from "./helpers.ts";

let h: Harness;
let client: Who;
const ids: string[] = [];

const create = async (title: string) => {
  const res = await call(h, "POST", "/tasks", client, taskBody({ title }));
  expect(res.status).toBe(201);
  return res.body.id as string;
};
const get = (query: string) => call(h, "GET", `/tasks?mine=client&${query}`, client);
const idsOf = (rows: { id: string }[]) => rows.map((row) => row.id);

beforeAll(async () => {
  h = await setup();
  client = await signIn(h);
  for (let i = 0; i < 5; i++) ids.push(await create(`Page task ${i}`));
  // Same millisecond, different microseconds: a millisecond cursor would skip or repeat these.
  for (const [i, id] of ids.entries()) {
    await h.db.query(
      "update tasks set created_at = '2026-01-01T00:00:00.123400Z'::timestamptz + $2 * interval '1 microsecond', amount = $3 where id = $1",
      [id, i, i < 3 ? "10000000" : "20000000"],
    );
  }
});
afterAll(() => h?.close());

async function walk(query: string, between?: () => Promise<unknown>) {
  const seen: string[] = [];
  let cursor = "";
  for (let page = 0; page < 10; page++) {
    const res = await get(`${query}&limit=2&cursor=${encodeURIComponent(cursor)}`);
    expect(res.status).toBe(200);
    seen.push(...idsOf(res.body.items));
    if (!res.body.nextCursor) return seen;
    cursor = res.body.nextCursor;
    if (page === 0) await between?.();
  }
  throw new Error("paging did not end");
}

describe("task list cursors (#12)", () => {
  it("walks every sort order exactly as the unpaged list", async () => {
    for (const sort of ["newest", "oldest", "reward_desc,oldest", "reward_asc", "deadline_desc"]) {
      const all = idsOf((await get(`sort=${sort}`)).body as unknown as { id: string }[]);
      expect(all).toHaveLength(5);
      expect(await walk(`sort=${sort}`), sort).toEqual(all);
    }
  });

  it("keeps the order stable while new rows are inserted", async () => {
    let added = "";
    const seen = await walk("sort=newest", async () => {
      added = await create("Inserted while paging");
    });
    expect(added).not.toBe("");
    expect(seen).toEqual([...ids].reverse());
    await h.db.query("delete from tasks where id = $1", [added]);
  });

  it("rejects malformed cursors and cursors from another sort order", async () => {
    const first = await get("sort=newest&limit=2&cursor=");
    const cursor = encodeURIComponent(first.body.nextCursor);
    expect((await get(`sort=oldest&cursor=${cursor}`)).status).toBe(400);
    const forged = Buffer.from(
      JSON.stringify({ sort: "newest", values: ["2026-99-99T00:00:00.000000Z"], id: ids[0] }),
    ).toString("base64url");
    for (const bad of ["nope", forged]) {
      expect((await get(`cursor=${bad}`)).status, bad).toBe(400);
    }
  });
});

describe("history cursors (#12)", () => {
  it("pages each list on its own and returns complete lists by default", async () => {
    const id = ids[0] as string;
    for (let i = 0; i < 3; i++) {
      await h.db.query(
        "insert into task_events (task_id, actor_type, action) values ($1, 'system', $2)",
        [id, `note_${i}`],
      );
      await h.db.query(
        "insert into disputes (task_id, opened_by_type, reason, status) values ($1, 'user', $2, 'resolved')",
        [id, `reason ${i}`],
      );
    }
    const path = `/tasks/${id}/history`;
    const full = await call(h, "GET", path, client);
    expect(full.body.events.length).toBeGreaterThanOrEqual(4);
    expect(full.body.disputes).toHaveLength(3);
    expect(Object.values(full.body.nextCursors)).toEqual([null, null, null, null, null, null]);

    for (const list of ["events", "disputes"] as const) {
      const seen: unknown[] = [];
      let next = "";
      do {
        const page = await call(h, "GET", `${path}?limit=1${next}`, client);
        expect(page.body[list]).toHaveLength(1);
        seen.push(...page.body[list]);
        const cursor = page.body.nextCursors[list];
        next = cursor ? `&${list}Cursor=${encodeURIComponent(cursor)}` : "";
      } while (next && seen.length < 20);
      expect(seen).toEqual(full.body[list]);
    }
    const wrongList = (await call(h, "GET", `${path}?limit=1`, client)).body.nextCursors.events;
    expect((await call(h, "GET", `${path}?disputesCursor=${wrongList}`, client)).status).toBe(400);
  });
});
