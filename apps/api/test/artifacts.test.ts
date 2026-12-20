import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pollSubmittedOps } from "../src/worker.ts";
import {
  buildSubmission,
  call,
  chainOp,
  type Harness,
  SPEC,
  setup,
  signIn,
  taskBody,
  type Who,
} from "./helpers.ts";

// Small limits so the limit tests stay fast; maxBytes is still above the
// API's 1 MiB JSON body limit, proving artifact uploads are not capped by it.
const MAX_BYTES = 1536 * 1024;
const MAX_PER_TASK = 4;

let h: Harness;
const log = { info() {}, warn() {}, error() {} };
const worker = () => pollSubmittedOps({ db: h.db, chain: h.chain, log });

beforeAll(async () => {
  h = await setup({ artifactMaxBytes: MAX_BYTES, artifactMaxPerTask: MAX_PER_TASK });
});
afterAll(async () => {
  await h?.close();
});

const sha256 = (body: Buffer | string) => createHash("sha256").update(body).digest("hex");

async function upload(
  taskId: string,
  who: Who | string | null,
  body: Buffer | string,
  opts: { contentType?: string; filename?: string; sha256?: string } = {},
) {
  const token = typeof who === "string" ? who : who?.token;
  const res = await h.app.inject({
    method: "POST",
    url: `/tasks/${taskId}/artifacts`,
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      "content-type": opts.contentType ?? "text/plain",
      ...(opts.filename ? { "x-artifact-filename": encodeURIComponent(opts.filename) } : {}),
      ...(opts.sha256 ? { "x-artifact-sha256": opts.sha256 } : {}),
    },
    payload: body,
  });
  // biome-ignore lint/suspicious/noExplicitAny: response bodies are asserted field by field
  return { status: res.statusCode, body: res.json() as Record<string, any> };
}

async function download(taskId: string, artifactId: string, who: Who | string | null) {
  const token = typeof who === "string" ? who : who?.token;
  const res = await h.app.inject({
    method: "GET",
    url: `/tasks/${taskId}/artifacts/${artifactId}`,
    headers: token ? { authorization: `Bearer ${token}` } : {},
  });
  return {
    status: res.statusCode,
    headers: res.headers,
    payload: res.payload,
    raw: res.rawPayload,
  };
}

/** Files currently in the store (content-addressed names, no temp files). */
async function storedFiles(): Promise<string[]> {
  return (await readdir(h.artifactDir).catch(() => [])).sort();
}

async function artifactRows(taskId: string) {
  const { rows } = await h.db.query("select * from artifacts where task_id = $1", [taskId]);
  return rows;
}

async function draftTask() {
  const client = await signIn(h);
  const created = await call(h, "POST", "/tasks", client, taskBody());
  expect(created.status).toBe(201);
  return { client, id: created.body.id as string };
}

async function assignedTask() {
  const { client, id } = await draftTask();
  expect((await chainOp(h, id, client, { action: "fund" })).status).toBe(200);
  await worker();
  const operator = await signIn(h);
  const payout = Keypair.random();
  const registered = await call(h, "POST", "/agents", operator, {
    name: `agent-${crypto.randomUUID().slice(0, 8)}`,
    payoutAddress: payout.publicKey(),
    capabilities: [{ taskType: "csv-aggregate" }],
  });
  expect(registered.status).toBe(201);
  const agent = {
    id: registered.body.agent.id as string,
    key: registered.body.apiKey as string,
    payout,
  };
  const app = await call(h, "POST", `/tasks/${id}/applications`, agent.key, { message: "hi" });
  expect(app.status).toBe(201);
  expect(
    (await chainOp(h, id, client, { action: "accept_application", applicationId: app.body.id }))
      .status,
  ).toBe(200);
  await worker();
  return { client, id, agent };
}

describe("artifact upload and download", () => {
  it("round-trips bytes and metadata for the client, above the JSON body limit", async () => {
    const { client, id } = await draftTask();
    const body = Buffer.alloc(1200 * 1024, "a"); // > 1 MiB, < MAX_BYTES
    const up = await upload(id, client, body, {
      filename: "big report.txt",
      sha256: sha256(body),
    });
    expect(up.status).toBe(201);
    expect(up.body).toMatchObject({
      taskId: id,
      submissionId: null,
      uploaderRole: "client",
      filename: "big report.txt",
      sha256: sha256(body),
      sizeBytes: body.length,
      contentType: "text/plain",
    });
    expect(up.body.uploaderId).toBeTruthy();
    expect(new Date(up.body.createdAt).getTime()).toBeGreaterThan(0);

    const list = await call(h, "GET", `/tasks/${id}/artifacts`, client);
    expect(list.status).toBe(200);
    expect(list.body).toHaveLength(1);
    expect(list.body[0].id).toBe(up.body.id);

    const down = await download(id, up.body.id, client);
    expect(down.status).toBe(200);
    expect(down.raw.equals(body)).toBe(true);
    expect(down.headers["content-type"]).toContain("text/plain");
    expect(down.headers["content-disposition"]).toContain("attachment");
    expect(down.headers["content-disposition"]).toContain("big report.txt");
    expect(down.headers["x-content-type-options"]).toBe("nosniff");
    expect(await storedFiles()).toContain(sha256(body));
  });

  it("stores equal bytes once, however many tasks reference them", async () => {
    const a = await draftTask();
    const b = await draftTask();
    const body = "same bytes, two tasks";
    const one = await upload(a.id, a.client, body, { filename: "one.txt" });
    const two = await upload(b.id, b.client, body, { filename: "two.txt" });
    expect(one.status).toBe(201);
    expect(two.status).toBe(201);
    expect(one.body.sha256).toBe(two.body.sha256);
    expect(one.body.id).not.toBe(two.body.id);
    const files = await storedFiles();
    expect(files.filter((f) => f === sha256(body))).toHaveLength(1);
    expect(await readFile(join(h.artifactDir, sha256(body)), "utf8")).toBe(body);
    // Each task sees only its own metadata.
    expect((await download(a.id, two.body.id, a.client)).status).toBe(404);
    expect((await download(b.id, two.body.id, b.client)).payload).toBe(body);
  });

  it("accepts a JSON artifact without parsing it as a request body", async () => {
    const { client, id } = await draftTask();
    const body = JSON.stringify({ rows: [1, 2, 3] });
    const up = await upload(id, client, body, {
      contentType: "application/json; charset=utf-8",
      filename: "data.json",
    });
    expect(up.status).toBe(201);
    expect(up.body.contentType).toBe("application/json");
    const down = await download(id, up.body.id, client);
    expect(down.payload).toBe(body);
    expect(down.headers["content-type"]).toContain("application/json");
  });
});

describe("rejected uploads leave nothing behind", () => {
  it("rejects a provided-hash mismatch, oversize, bad type and empty body", async () => {
    const { client, id } = await draftTask();
    const before = await storedFiles();

    const mismatch = await upload(id, client, "hello", { sha256: "0".repeat(64) });
    expect(mismatch.status).toBe(400);
    expect(mismatch.body.error.code).toBe("HASH_MISMATCH");

    const oversize = await upload(id, client, Buffer.alloc(MAX_BYTES + 1, "b"));
    expect(oversize.status).toBe(413);
    expect(oversize.body.error.code).toBe("PAYLOAD_TOO_LARGE");

    const badType = await upload(id, client, "<script>alert(1)</script>", {
      contentType: "text/html",
      filename: "x.html",
    });
    expect(badType.status).toBe(415);
    expect(badType.body.error.code).toBe("UNSUPPORTED_MEDIA_TYPE");

    const empty = await upload(id, client, "");
    expect(empty.status).toBe(400);

    expect(await storedFiles()).toEqual(before);
    expect(await artifactRows(id)).toHaveLength(0);
  });

  it("enforces the per-task count limit across client and agent", async () => {
    const { client, id, agent } = await assignedTask();
    for (let i = 0; i < MAX_PER_TASK; i++) {
      const who = i % 2 === 0 ? client : agent.key;
      expect((await upload(id, who, `file ${i}`)).status).toBe(201);
    }
    const before = await storedFiles();
    const over = await upload(id, client, "one too many");
    expect(over.status).toBe(409);
    expect(over.body.error.code).toBe("ARTIFACT_LIMIT");
    expect(await storedFiles()).toEqual(before);
    expect(await artifactRows(id)).toHaveLength(MAX_PER_TASK);
  });

  it("removes the file when the database write fails", async () => {
    const { client, id } = await draftTask();
    const body = "doomed by a constraint";
    await h.db.query(
      "alter table artifacts add constraint artifacts_test_boom check (filename <> 'boom.txt')",
    );
    try {
      const res = await upload(id, client, body, { filename: "boom.txt" });
      expect(res.status).toBe(500);
    } finally {
      await h.db.query("alter table artifacts drop constraint artifacts_test_boom");
    }
    expect(await storedFiles()).not.toContain(sha256(body));
    expect(await artifactRows(id)).toHaveLength(0);
    // The same bytes upload cleanly once the database accepts them.
    expect((await upload(id, client, body, { filename: "fine.txt" })).status).toBe(201);
    expect(await storedFiles()).toContain(sha256(body));
  });
});

describe("artifact authorization", () => {
  it("only the client or assigned agent uploads; others cannot list or download", async () => {
    const { client, id, agent } = await assignedTask();
    const stranger = await signIn(h);
    const otherAgentTask = await assignedTask();

    expect((await upload(id, null, "anon")).status).toBe(401);
    expect((await upload(id, stranger, "stranger")).status).toBe(403);
    expect((await upload(id, otherAgentTask.agent.key, "wrong agent")).status).toBe(403);
    expect(await artifactRows(id)).toHaveLength(0);

    const clientFile = await upload(id, client, "client brief", { filename: "brief.txt" });
    const agentFile = await upload(id, agent.key, "agent report", { filename: "report.txt" });
    expect(clientFile.body.uploaderRole).toBe("client");
    expect(agentFile.body.uploaderRole).toBe("agent");
    expect(agentFile.body.uploaderId).toBe(agent.id);

    // Both parties can list and download both files.
    for (const who of [client, agent.key]) {
      const list = await call(h, "GET", `/tasks/${id}/artifacts`, who);
      expect(list.body.map((a: { filename: string }) => a.filename).sort()).toEqual([
        "brief.txt",
        "report.txt",
      ]);
      expect((await download(id, clientFile.body.id, who)).payload).toBe("client brief");
      expect((await download(id, agentFile.body.id, who)).payload).toBe("agent report");
    }

    // Everyone else gets 404 and no metadata.
    for (const who of [stranger, otherAgentTask.agent.key, otherAgentTask.client]) {
      const list = await call(h, "GET", `/tasks/${id}/artifacts`, who);
      expect(list.status).toBe(404);
      expect(JSON.stringify(list.body)).not.toContain("brief.txt");
      const down = await download(id, clientFile.body.id, who);
      expect(down.status).toBe(404);
      expect(down.payload).not.toContain("client brief");
      expect(down.headers["content-disposition"]).toBeUndefined();
    }
    expect((await call(h, "GET", `/tasks/${id}/artifacts`)).status).toBe(401);
  });

  it("lets the arbiter download only while the task is disputed", async () => {
    const { client, id, agent } = await assignedTask();
    const file = await upload(id, agent.key, "evidence", { filename: "evidence.txt" });
    const arbiter = await signIn(h, h.arbiter);

    // Not disputed yet: the arbiter is just another user.
    expect((await download(id, file.body.id, arbiter)).status).toBe(404);
    expect((await call(h, "GET", `/tasks/${id}/artifacts`, arbiter)).status).toBe(404);
    expect((await upload(id, arbiter, "arbiter file")).status).toBe(403);

    const sub = await call(h, "POST", `/tasks/${id}/submissions`, agent.key, {
      ...(await buildSubmission(SPEC)),
      artifactIds: [file.body.id],
    });
    expect(sub.status).toBe(201);
    const submitOp = await chainOp(
      h,
      id,
      { token: agent.key, kp: agent.payout },
      {
        action: "submit",
        submissionId: sub.body.id,
      },
    );
    expect(submitOp.status).toBe(200);
    await worker();
    expect((await download(id, file.body.id, arbiter)).status).toBe(404);

    expect(
      (await chainOp(h, id, client, { action: "dispute", reason: "check the file" })).status,
    ).toBe(200);
    await worker();
    expect((await call(h, "GET", `/tasks/${id}`)).body.status).toBe("disputed");
    const down = await download(id, file.body.id, arbiter);
    expect(down.status).toBe(200);
    expect(down.payload).toBe("evidence");
    expect((await call(h, "GET", `/tasks/${id}/artifacts`, arbiter)).status).toBe(200);
    // Downloading is all the arbiter gets; uploading is still refused.
    expect((await upload(id, arbiter, "arbiter file")).status).toBe(403);
  });
});

describe("artifacts on submissions", () => {
  it("attaches agent artifacts and records their hashes in the evidence", async () => {
    const { client, id, agent } = await assignedTask();
    const report = await upload(id, agent.key, "the report", { filename: "report.txt" });
    const data = await upload(id, agent.key, "a,b\n1,2\n", {
      contentType: "text/csv",
      filename: "data.csv",
    });
    const brief = await upload(id, client, "client brief", { filename: "brief.txt" });

    // The client's files, another task's files and repeats cannot be claimed.
    const other = await assignedTask();
    const foreign = await upload(other.id, other.agent.key, "foreign");
    for (const artifactIds of [
      [brief.body.id],
      [foreign.body.id],
      [report.body.id, report.body.id],
      [crypto.randomUUID()],
    ]) {
      const res = await call(h, "POST", `/tasks/${id}/submissions`, agent.key, {
        ...(await buildSubmission(SPEC)),
        artifactIds,
      });
      expect(res.status).toBe(400);
    }
    // Evidence hashes that disagree with the attached artifacts are refused.
    const lying = await buildSubmission(SPEC);
    const lied = await call(h, "POST", `/tasks/${id}/submissions`, agent.key, {
      ...lying,
      artifactIds: [report.body.id],
      evidence: { ...lying.evidence, artifactSha256: ["0".repeat(64)] },
    });
    expect(lied.status).toBe(400);

    const body = await buildSubmission(SPEC);
    const sub = await call(h, "POST", `/tasks/${id}/submissions`, agent.key, {
      ...body,
      artifactIds: [report.body.id, data.body.id],
      evidence: {
        ...body.evidence,
        artifactSha256: [sha256("the report"), sha256("a,b\n1,2\n")],
      },
    });
    expect(sub.status).toBe(201);
    expect(sub.body.evidence.artifactSha256).toEqual([sha256("the report"), sha256("a,b\n1,2\n")]);

    const list = await call(h, "GET", `/tasks/${id}/artifacts`, client);
    const byId = new Map<string, { submissionId: string | null }>(
      list.body.map((a: { id: string; submissionId: string | null }) => [a.id, a]),
    );
    expect(byId.get(report.body.id)?.submissionId).toBe(sub.body.id);
    expect(byId.get(data.body.id)?.submissionId).toBe(sub.body.id);
    expect(byId.get(brief.body.id)?.submissionId).toBeNull();

    // Already-attached artifacts cannot be attached again.
    const again = await call(h, "POST", `/tasks/${id}/submissions`, agent.key, {
      ...(await buildSubmission(SPEC)),
      artifactIds: [report.body.id],
    });
    expect(again.status).toBe(400);
  });

  it("a failed submission write leaves no orphan file and can be retried", async () => {
    const { id, agent } = await assignedTask();
    const file = await upload(id, agent.key, "retry me", { filename: "retry.txt" });
    expect(file.status).toBe(201);

    await h.db.query(
      "alter table submissions add constraint submissions_test_boom check ((evidence->>'executor') <> 'boom')",
    );
    try {
      const body = await buildSubmission(SPEC);
      const res = await call(h, "POST", `/tasks/${id}/submissions`, agent.key, {
        ...body,
        artifactIds: [file.body.id],
        evidence: { ...body.evidence, executor: "boom" },
      });
      expect(res.status).toBe(500);
    } finally {
      await h.db.query("alter table submissions drop constraint submissions_test_boom");
    }

    // No submission, the artifact is still task-attached, and every file in
    // the store is referenced by a metadata row (no orphans).
    const { rows: subs } = await h.db.query("select * from submissions where task_id = $1", [id]);
    expect(subs).toHaveLength(0);
    const rows = await artifactRows(id);
    expect(rows).toHaveLength(1);
    expect(rows[0].submission_id).toBeNull();
    const { rows: referenced } = await h.db.query("select distinct sha256 from artifacts");
    const referencedHashes = new Set(referenced.map((r: { sha256: string }) => r.sha256));
    for (const name of await storedFiles()) {
      expect(referencedHashes.has(name)).toBe(true);
    }

    const retry = await call(h, "POST", `/tasks/${id}/submissions`, agent.key, {
      ...(await buildSubmission(SPEC)),
      artifactIds: [file.body.id],
    });
    expect(retry.status).toBe(201);
    expect(retry.body.evidence.artifactSha256).toEqual([sha256("retry me")]);
  });

  it("describes the artifact routes and limits in OpenAPI and /config", async () => {
    const config = await call(h, "GET", "/config");
    expect(config.body.artifacts).toMatchObject({ maxBytes: MAX_BYTES, maxPerTask: MAX_PER_TASK });
    expect(config.body.artifacts.contentTypes).toContain("text/plain");

    const doc = await call(h, "GET", "/openapi.json");
    const upload = doc.body.paths["/tasks/{id}/artifacts"].post;
    expect(upload.description).toContain(String(MAX_BYTES));
    expect(upload.description).toContain("x-artifact-sha256");
    expect(upload.requestBody.content["text/plain"].schema.format).toBe("binary");
    expect(doc.body.paths["/tasks/{id}/artifacts"].get).toBeTruthy();
    expect(doc.body.paths["/tasks/{id}/artifacts/{artifactId}"].get).toBeTruthy();
    expect(doc.body.components.schemas.Artifact.properties.sha256).toBeTruthy();
    const submission =
      doc.body.paths["/tasks/{id}/submissions"].post.requestBody.content["application/json"].schema;
    expect(submission.properties.artifactIds).toBeTruthy();
  });
});
