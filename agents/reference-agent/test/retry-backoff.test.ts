import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keypairSigner } from "@agentflow/stellar";
import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, expect, it, vi } from "vitest";
import { ReferenceAgent } from "../src/agent.ts";
import { ApiClient, ApiRequestError } from "../src/api-client.ts";

let dir: string | undefined;

afterEach(async () => {
  vi.unstubAllGlobals();
  if (dir) {
    await rm(dir, { recursive: true, force: true });
    dir = undefined;
  }
});

it("ApiClient retries transient 503/429 errors and fails fast on 400", async () => {
  let attempts = 0;
  vi.stubGlobal("fetch", async () => {
    attempts += 1;
    if (attempts === 1) {
      return new Response(JSON.stringify({ error: { code: "UNAVAILABLE", message: "busy" } }), {
        status: 503,
      });
    }
    if (attempts === 2) {
      return new Response(JSON.stringify({ error: { code: "RATE_LIMIT", message: "slow down" } }), {
        status: 429,
      });
    }
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  });

  const client = new ApiClient({ baseUrl: "http://localhost:8787", token: "k", retries: 3 });
  const res = await client.get<{ ok: boolean }>("/health");
  expect(res.ok).toBe(true);
  expect(attempts).toBe(3);

  let badAttempts = 0;
  vi.stubGlobal("fetch", async () => {
    badAttempts += 1;
    return new Response(JSON.stringify({ error: { code: "BAD_INPUT", message: "nope" } }), {
      status: 400,
    });
  });
  await expect(client.post("/tasks", {})).rejects.toBeInstanceOf(ApiRequestError);
  expect(badAttempts).toBe(1);
});

it("ReferenceAgent persists checkpoint state across restart and emits structured status logs", async () => {
  dir = await mkdtemp(join(tmpdir(), "agent-ckpt-"));
  const kp = Keypair.random();
  const logs: Record<string, unknown>[] = [];

  vi.stubGlobal("fetch", async (url: string) => {
    const pathname = new URL(url).pathname;
    if (pathname === "/me") {
      return Response.json({
        kind: "agent",
        agent: {
          id: "agent-1",
          name: "test-agent",
          payout_address: kp.publicKey(),
          capabilities: [{ taskType: "csv-aggregate", maxRows: 100 }],
        },
      });
    }
    if (pathname === "/config") {
      return Response.json({
        network: "testnet",
        escrowContract: "CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAD2KM",
      });
    }
    if (pathname === "/tasks" && url.toString().includes("status=open")) {
      return Response.json([
        {
          id: "task-low-reward",
          onchainId: "1",
          title: "Low reward task",
          taskType: "csv-aggregate",
          status: "open",
          reward: { asset: "XLM", amount: "0.1" },
          deadline: new Date(Date.now() + 86_400_000).toISOString(),
          constraints: { maxDurationSeconds: 60 },
          rejections: 0,
          reviewWindowSeconds: null,
          submittedAt: null,
          client: { address: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF" },
        },
      ]);
    }
    if (pathname === "/tasks/task-low-reward") {
      return Response.json({
        id: "task-low-reward",
        onchainId: "1",
        title: "Low reward task",
        taskType: "csv-aggregate",
        status: "open",
        reward: { asset: "XLM", amount: "0.1" },
        deadline: new Date(Date.now() + 86_400_000).toISOString(),
        constraints: { maxDurationSeconds: 60 },
        rejections: 0,
        reviewWindowSeconds: null,
        submittedAt: null,
        client: { address: "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF" },
      });
    }
    return Response.json([]);
  });

  const agent1 = new ReferenceAgent({
    apiUrl: "http://localhost:8787",
    apiKey: "afk_test",
    signer: keypairSigner(kp.secret()),
    minReward: "1",
    stateDir: dir,
    maxExecutionAttempts: 2,
    maxFeeStroops: 10_000_000n,
    log: (entry) => logs.push(entry),
  });
  await agent1.init();
  await agent1.runOnce();

  const rawState = await readFile(join(dir, "state.json"), "utf8");
  const persisted = JSON.parse(rawState) as { declined: Record<string, string[]> };
  expect(persisted.declined["task-low-reward"]).toBeDefined();
  expect(logs.some((e) => e.event === "agent_ready")).toBe(true);
  expect(logs.some((e) => e.event === "declined")).toBe(true);

  const agent2 = new ReferenceAgent({
    apiUrl: "http://localhost:8787",
    apiKey: "afk_test",
    signer: keypairSigner(kp.secret()),
    minReward: "1",
    stateDir: dir,
    maxExecutionAttempts: 2,
    maxFeeStroops: 10_000_000n,
    log: (entry) => logs.push(entry),
  });
  await agent2.init();
  await agent2.runOnce();
});
