/**
 * End-to-end run of the Claude-backed js-function executor against the real
 * API (Postgres-backed) and the in-memory escrow stand-in, with a local fake
 * Anthropic Messages API server in place of Claude.
 */
import { mkdtemp } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keypairSigner } from "@agentflow/stellar";
import Anthropic from "@anthropic-ai/sdk";
import { Keypair } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startWorker } from "../../../apps/api/src/worker.ts";
import {
  call,
  chainOp,
  type Harness,
  setup,
  signIn,
  taskBody,
} from "../../../apps/api/test/helpers.ts";
import { ReferenceAgent } from "../src/agent.ts";
import { ClaudeCodeWriter, DEFAULT_MODEL } from "../src/executors/claude-writer.ts";
import { createExecutors } from "../src/executors/index.ts";

let h: Harness;
let url: string;
let stopWorker: () => void;
const logs: Record<string, unknown>[] = [];

beforeAll(async () => {
  h = await setup();
  await h.app.listen({ port: 0, host: "127.0.0.1" });
  const address = h.app.server.address();
  url = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}`;
  stopWorker = startWorker(
    { db: h.db, chain: h.chain, log: { info() {}, warn() {}, error() {} } },
    150,
  );
});
afterAll(async () => {
  stopWorker?.();
  await h?.close();
});

interface ModelRequest {
  model: string;
  messages: { role: string; content: unknown }[];
  output_config?: { format?: { type?: string } };
}

/** Local stand-in for the Anthropic Messages API that returns scripted code. */
async function fakeClaude(answers: string[]) {
  const requests: ModelRequest[] = [];
  let next = 0;
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => {
      raw += chunk;
    });
    req.on("end", () => {
      if (req.method !== "POST" || !req.url?.startsWith("/v1/messages")) {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ type: "error", error: { type: "not_found_error" } }));
        return;
      }
      const request = JSON.parse(raw) as ModelRequest;
      requests.push(request);
      const code = answers[Math.min(next++, answers.length - 1)] as string;
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: `msg_${requests.length}`,
          type: "message",
          role: "assistant",
          model: request.model,
          content: [{ type: "text", text: JSON.stringify({ code }) }],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: { input_tokens: 10, output_tokens: 10 },
        }),
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

async function newAgent(writer: ClaudeCodeWriter) {
  const operator = await signIn(h);
  const payout = Keypair.random();
  const reg = await call(h, "POST", "/agents", operator, {
    name: `claude-${crypto.randomUUID().slice(0, 6)}`,
    payoutAddress: payout.publicKey(),
    capabilities: [{ taskType: "js-function" }],
  });
  const agent = new ReferenceAgent({
    apiUrl: url,
    apiKey: reg.body.apiKey,
    signer: keypairSigner(payout.secret()),
    minReward: "1",
    stateDir: await mkdtemp(join(tmpdir(), "agentflow-claude-agent-")),
    maxExecutionAttempts: 2,
    maxFeeStroops: 50_000_000n,
    executors: createExecutors({ writer }),
    log: (e) => logs.push(e),
  });
  await agent.init();
  return { agent, id: reg.body.agent.id as string };
}

const JS_SPEC = {
  type: "js-function",
  version: 1,
  functionName: "slugify",
  prompt:
    "Lower-case the string and join its words with single hyphens, dropping other characters.",
  tests: [
    { args: ["Hello World"], expected: "hello-world" },
    { args: ["  Soroban   escrow! "], expected: "soroban-escrow" },
    { args: ["a_b c"], expected: "ab-c" },
  ],
};
const WRONG = "function slugify(s) { return s; }";
const SLUGIFY = `function slugify(s) {
  return s.toLowerCase().replace(/[^a-z0-9\\s]/g, "").trim().split(/\\s+/).join("-");
}`;

async function openJsTask() {
  const client = await signIn(h);
  const created = await call(
    h,
    "POST",
    "/tasks",
    client,
    taskBody({
      title: "Slugify a title",
      acceptanceCriteria: "Passes the tests.",
      spec: JS_SPEC,
      constraints: { maxDurationSeconds: 300 },
    }),
  );
  await chainOp(h, created.body.id, client, { action: "fund" });
  await waitFor(
    async () => (await call(h, "GET", `/tasks/${created.body.id}`)).body.status === "open",
  );
  return { client, id: created.body.id as string };
}

async function waitFor(check: () => Promise<boolean>, ms = 15_000) {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error("timed out waiting");
}

const status = async (id: string) => (await call(h, "GET", `/tasks/${id}`)).body.status;

describe("Claude-backed executor end to end (scripted model server)", () => {
  it("discovers, executes with ClaudeCodeWriter and submits the verified output", async () => {
    const model = await fakeClaude([WRONG, SLUGIFY]);
    try {
      const client = new Anthropic({
        apiKey: "test-key",
        baseURL: model.url,
        maxRetries: 0,
      });
      const writer = new ClaudeCodeWriter({ client });
      const { agent } = await newAgent(writer);
      const { client: taskClient, id } = await openJsTask();

      // Discover and apply.
      await agent.runOnce();
      const apps = await call(h, "GET", `/tasks/${id}/applications`, taskClient);
      expect(apps.body).toHaveLength(1);
      expect(apps.body[0].message).toContain(DEFAULT_MODEL);

      // Assign, execute and submit.
      await chainOp(h, id, taskClient, {
        action: "accept_application",
        applicationId: apps.body[0].id,
      });
      await waitFor(async () => (await status(id)) === "assigned");
      await agent.runOnce();
      expect(await status(id)).toBe("under_review");

      // The SDK sent two Messages requests to the local server, with feedback
      // after the first scripted answer failed the tests.
      expect(model.requests).toHaveLength(2);
      expect(model.requests[0]?.model).toBe(DEFAULT_MODEL);
      expect(model.requests[0]?.output_config?.format?.type).toBe("json_schema");
      expect(JSON.stringify(model.requests[0]?.messages)).toContain("slugify");
      expect(JSON.stringify(model.requests[1]?.messages)).toContain("0 of 3 tests passed");

      const history = await call(h, "GET", `/tasks/${id}/history`, taskClient);
      expect(history.body.submissions).toHaveLength(1);
      const submission = history.body.submissions[0];
      expect(submission.output).toEqual({ language: "javascript", code: SLUGIFY });
      expect(submission.verification).toMatchObject({
        method: "test-suite",
        matches: true,
        passed: 3,
        total: 3,
      });
      expect(history.body.agentRuns.map((r: { status: string }) => r.status)).toEqual(
        expect.arrayContaining(["evaluating", "accepted", "executing", "succeeded", "submitted"]),
      );

      // Approve and get paid.
      await chainOp(h, id, taskClient, { action: "approve" });
      await waitFor(async () => (await status(id)) === "paid");
      expect(await status(id)).toBe("paid");
    } finally {
      await model.close();
    }
  });

  it("does not submit when the scripted model returns wrong output every round", async () => {
    const model = await fakeClaude([WRONG]);
    try {
      const client = new Anthropic({
        apiKey: "test-key",
        baseURL: model.url,
        maxRetries: 0,
      });
      const writer = new ClaudeCodeWriter({ client });
      const { agent } = await newAgent(writer);
      const { client: taskClient, id } = await openJsTask();

      await agent.runOnce();
      const apps = await call(h, "GET", `/tasks/${id}/applications`, taskClient);
      expect(apps.body).toHaveLength(1);
      await chainOp(h, id, taskClient, {
        action: "accept_application",
        applicationId: apps.body[0].id,
      });
      await waitFor(async () => (await status(id)) === "assigned");

      await agent.runOnce();
      expect(model.requests).toHaveLength(3);
      await waitFor(async () => (await status(id)) === "open");
      const history = await call(h, "GET", `/tasks/${id}/history`, taskClient);
      expect(history.body.submissions).toHaveLength(0);
      expect(history.body.agentRuns.map((r: { status: string }) => r.status)).toEqual(
        expect.arrayContaining(["executing", "failed", "declined"]),
      );
    } finally {
      await model.close();
    }
  });
});
