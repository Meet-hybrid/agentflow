import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call, type Harness, setup, signIn, taskBody, type Who } from "./helpers.ts";

let h: Harness;
let client: Who;

beforeAll(async () => {
  h = await setup();
  client = await signIn(h);
});
afterAll(async () => {
  await h?.close();
});

describe("bulk task transfer", () => {
  it("imports valid JSON tasks while reporting invalid rows individually", async () => {
    const response = await call(h, "POST", "/tasks/import", client, {
      tasks: [taskBody({ title: "Imported valid task" }), taskBody({ title: "x" })],
    });

    expect(response.status).toBe(200);
    expect(response.body.created).toBe(1);
    expect(response.body.failed).toBe(1);
    expect(response.body.results[0].status).toBe("created");
    expect(response.body.results[1]).toMatchObject({
      row: 2,
      status: "failed",
      error: { code: "BAD_REQUEST" },
    });
  });

  it("exports only the caller's filtered tasks in JSON and CSV and accepts CSV imports", async () => {
    const imported = await call(h, "POST", "/tasks/import", client, {
      tasks: [
        taskBody({ title: "Export this task" }),
        taskBody({ title: "Do not export this task" }),
      ],
    });
    const [exportedId, hiddenId] = imported.body.results.map(
      (result: { taskId: string }) => result.taskId,
    );
    await h.db.query("update tasks set status='paid' where id=$1", [exportedId]);
    await h.db.query("update tasks set status='open' where id=$1", [hiddenId]);

    const json = await call(h, "GET", "/tasks/export?format=json&status=paid", client);
    expect(json.body.tasks).toHaveLength(1);
    expect(json.body.tasks[0].title).toBe("Export this task");

    const csv = await h.app.inject({
      method: "GET",
      url: "/tasks/export?format=csv&status=paid",
      headers: { authorization: `Bearer ${client.token}` },
    });
    expect(csv.statusCode).toBe(200);
    expect(csv.headers["content-type"]).toContain("text/csv");
    expect(csv.body).toContain("Export this task");
    const csvImport = await h.app.inject({
      method: "POST",
      url: "/tasks/import",
      headers: {
        authorization: `Bearer ${client.token}`,
        "content-type": "text/csv",
      },
      payload: csv.body,
    });
    expect(csvImport.statusCode).toBe(200);
    expect(csvImport.json()).toMatchObject({ created: 1, failed: 0 });
  });
});
