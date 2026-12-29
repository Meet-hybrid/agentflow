import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call, type Harness, setup, signIn, taskBody } from "./helpers.ts";

let h: Harness;
let client: Awaited<ReturnType<typeof signIn>>;
const ids: Record<string, string> = {};

beforeAll(async () => {
  h = await setup();
  client = await signIn(h);
  const rows = [
    [
      "phrase",
      "open",
      "A rare cobalt phrase appears here.",
      "csv-aggregate",
      "criteria search text",
    ],
    [
      "word",
      "open",
      "Cobalt appears in a different context.",
      "csv-aggregate",
      "Violet requirements apply.",
    ],
    ["draft", "draft", "Private cobalt draft.", "csv-aggregate", "Private criterion."],
    ["prompt", "open", "Prompt search target.", "js-function", "Prompt task criteria."],
  ] as const;
  for (const [key, status, description, type, acceptanceCriteria] of rows) {
    const body = taskBody({
      title: `Indexed ${key} ${crypto.randomUUID()}`,
      description,
      acceptanceCriteria,
      spec:
        type === "js-function"
          ? {
              type,
              version: 1,
              functionName: "solve",
              prompt: "Transform cobalt records into a useful result.",
              tests: [{ args: [], expected: null }],
            }
          : taskBody().spec,
    });
    const created = await call(h, "POST", "/tasks", client, body);
    expect(created.status).toBe(201);
    ids[key] = created.body.id;
    await h.db.query("update tasks set status=$2 where id=$1", [created.body.id, status]);
  }
  await h.db.query("update tasks set description=$2 where id=$1", [
    ids.phrase,
    '<img src=x onerror="alert(1)"> rare cobalt safe & sound result.',
  ]);
});

afterAll(() => h.close());

const search = (query: string, token?: string) => call(h, "GET", `/tasks?${query}`, token);

describe("ranked task search (#129)", () => {
  it("finds text in task fields and the js-function prompt with safe snippets", async () => {
    const result = await search("q=cobalt");
    const found = result.body.filter((task: { id: string }) =>
      [ids.phrase, ids.word, ids.prompt].includes(task.id),
    );
    expect(found).toHaveLength(3);
    expect(found.every((task: { searchSnippet: string }) => task.searchSnippet)).toBe(true);
    const snippet = found.find((task: { id: string }) => task.id === ids.phrase).searchSnippet;
    // Postgres drops the tag itself; the rest of the text is escaped.
    expect(snippet).toContain("safe &amp; sound");
    expect(snippet).not.toContain("<img");
    expect(snippet).toContain("<mark>");
  });

  it("supports phrases, combined filters, offsets, and deterministic ordering", async () => {
    const phrase = await search('q="rare cobalt"&status=open&taskType=csv-aggregate');
    expect(phrase.body.map((task: { id: string }) => task.id)).toEqual([ids.phrase]);
    expect((await search("q=violet")).body.map((task: { id: string }) => task.id)).toEqual([
      ids.word,
    ]);
    expect((await search("q=the")).body).toEqual([]);
    const page = await search("q=cobalt&status=open&offset=1&limit=1");
    const repeat = await search("q=cobalt&status=open&offset=1&limit=1");
    expect(page.body.map((task: { id: string }) => task.id)).toEqual(
      repeat.body.map((task: { id: string }) => task.id),
    );
  });

  it("pages search results by cursor in the same order as the full list", async () => {
    const all = (await search("q=cobalt")).body.map((task: { id: string }) => task.id);
    const seen: string[] = [];
    let cursor = "";
    do {
      const page = await search(`q=cobalt&limit=1&cursor=${encodeURIComponent(cursor)}`);
      expect(page.status).toBe(200);
      expect(page.body.items[0].searchSnippet).toContain("<mark>");
      seen.push(...page.body.items.map((task: { id: string }) => task.id));
      cursor = page.body.nextCursor ?? "";
    } while (cursor && seen.length < 20);
    expect(seen).toEqual(all);
    const listCursor = (await search("limit=1&cursor=")).body.nextCursor;
    expect((await search(`q=cobalt&cursor=${encodeURIComponent(listCursor)}`)).status).toBe(400);
  });

  it("ignores blank queries, protects drafts, and validates query bounds", async () => {
    const blank = await search("q=%20%20");
    expect(blank.status).toBe(200);
    expect(blank.body.some((task: { id: string }) => task.id === ids.draft)).toBe(false);
    const ownDraft = await search("q=cobalt&mine=client", client.token);
    expect(ownDraft.body.some((task: { id: string }) => task.id === ids.draft)).toBe(true);
    expect((await search(`q=${"x".repeat(201)}`)).status).toBe(400);
    expect((await search("q=cobalt&offset=-1")).status).toBe(400);
    expect((await search("q=cobalt%27%3Bselect")).status).toBe(200);
  });

  it("publishes q and offset in OpenAPI", async () => {
    const openapi = await call(h, "GET", "/openapi.json");
    const params = openapi.body.paths["/tasks"].get.parameters.map(
      (item: { name: string }) => item.name,
    );
    expect(params).toEqual(expect.arrayContaining(["q", "offset"]));
    expect(
      openapi.body.paths["/tasks"].get.responses["200"].content["application/json"].schema.items
        .properties.searchSnippet,
    ).toBeDefined();
  });
});
