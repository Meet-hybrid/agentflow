import { mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keypairSigner } from "@agentflow/stellar";
import { Keypair } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ReferenceAgent } from "../src/agent.ts";
import { ApiRequestError } from "../src/api-client.ts";
import { csvAggregateExecutor } from "../src/executors/index.ts";
import {
  CheckpointStore,
  classifyError,
  computeBackoffDelayMs,
  readAgentStatus,
  retryWithBackoff,
} from "../src/recovery.ts";
import { SandboxError } from "../src/sandbox.ts";

let tempDir: string | undefined;

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  if (tempDir) {
    await rm(tempDir, { recursive: true, force: true });
    tempDir = undefined;
  }
});

describe("recovery retry policy, checkpoints, and status reporting (#243)", () => {
  it("computes capped exponential backoff with optional deterministic jitter", () => {
    const policy = {
      baseDelayMs: 1000,
      maxDelayMs: 5000,
      backoffMultiplier: 2,
      jitterRatio: 0,
    };
    expect(computeBackoffDelayMs(1, policy)).toBe(1000);
    expect(computeBackoffDelayMs(2, policy)).toBe(2000);
    expect(computeBackoffDelayMs(3, policy)).toBe(4000);
    expect(computeBackoffDelayMs(4, policy)).toBe(5000);
    expect(computeBackoffDelayMs(0, policy)).toBe(0);

    // Deterministic jitter: random=0 -> -20%, random=1 -> +20%
    expect(computeBackoffDelayMs(1, { ...policy, jitterRatio: 0.2 }, () => 0)).toBe(800);
    expect(computeBackoffDelayMs(1, { ...policy, jitterRatio: 0.2 }, () => 1)).toBe(1200);
  });

  it("classifies transient vs permanent errors and retries transient operations with backoff", async () => {
    expect(classifyError(new SandboxError("timeout", "timed out"))).toBe("transient");
    expect(classifyError(new SandboxError("crashed", "oom"))).toBe("transient");
    expect(classifyError(new SandboxError("task_error", "bad spec"))).toBe("permanent");
    expect(classifyError(new ApiRequestError(503, "UNAVAILABLE", "down"))).toBe("transient");
    expect(classifyError(new ApiRequestError(429, "RATE_LIMITED", "slow down"))).toBe("transient");
    expect(classifyError(new ApiRequestError(400, "BAD_REQUEST", "bad"))).toBe("permanent");

    const delays: number[] = [];
    let calls = 0;
    const value = await retryWithBackoff(
      async () => {
        calls += 1;
        if (calls < 3) throw new ApiRequestError(503, "TEMP", "try again");
        return "ok";
      },
      {
        policy: { baseDelayMs: 250, maxDelayMs: 2000, backoffMultiplier: 2, maxRetries: 3 },
        wait: async (ms) => {
          delays.push(ms);
        },
      },
    );
    expect(value).toBe("ok");
    expect(calls).toBe(3);
    expect(delays).toEqual([250, 500]);

    // Permanent errors abort immediately without sleeping
    let permCalls = 0;
    await expect(
      retryWithBackoff(
        async () => {
          permCalls += 1;
          throw new SandboxError("task_error", "invalid csv");
        },
        {
          policy: { baseDelayMs: 250, maxRetries: 3 },
          wait: async () => {},
        },
      ),
    ).rejects.toThrow("invalid csv");
    expect(permCalls).toBe(1);
  });

  it("persists private checkpoints atomically and survives corrupt files gracefully", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "agent-cp-"));
    const store = new CheckpointStore(tempDir);
    await store.load();
    await store.set({
      taskId: "task_1",
      key: "task_1:r0",
      round: 0,
      stage: "retry_scheduled",
      attempt: 1,
      nextRetryAt: 1_700_000_005_000,
      lastError: "transient network error",
      lastErrorKind: "crashed",
      submissionId: null,
      updatedAt: "2026-12-20T00:00:00.000Z",
    });

    if (process.platform !== "win32") {
      expect((await stat(store.path)).mode & 0o777).toBe(0o600);
    }

    const reloaded = new CheckpointStore(tempDir);
    await reloaded.load();
    expect(reloaded.get("task_1:r0")?.stage).toBe("retry_scheduled");
    expect(reloaded.listPublic()).toHaveLength(1);

    // Corrupt checkpoint file falls back cleanly to empty state
    await writeFile(store.path, "{corrupt", { mode: 0o600 });
    const recovered = new CheckpointStore(tempDir);
    await recovered.load();
    expect(recovered.listPublic()).toEqual([]);
  });

  it("resumes cached execution checkpoint after crash, enforces retry backoff, and writes status.json", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(1_700_000_000_000);
    tempDir = await mkdtemp(join(tmpdir(), "agent-recovery-status-"));
    const payout = Keypair.random();

    const task = {
      id: "task_rec_1",
      onchainId: "1",
      title: "Recoverable CSV task",
      taskType: "csv-aggregate",
      spec: { csv: "k,v\na,1\n", groupBy: "k", agg: "sum", column: "v" },
      status: "in_progress",
      reward: { asset: "XLM", amount: "5" },
      deadline: new Date(Date.now() + 3_600_000).toISOString(),
      constraints: { maxDurationSeconds: 30 },
      rejections: 0,
      reviewWindowSeconds: 60,
      submittedAt: null,
      client: { address: Keypair.random().publicKey() },
    };

    let failSubmission = true;
    let submitted = false;
    const logs: Record<string, unknown>[] = [];

    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
      const path = new URL(url).pathname + new URL(url).search;
      if (path === "/me") {
        return Response.json({
          kind: "agent",
          agent: {
            id: "agt_1",
            name: "resilient-agent",
            payout_address: payout.publicKey(),
            capabilities: [{ taskType: "csv-aggregate", maxRows: 1000 }],
          },
        });
      }
      if (path === "/config") {
        return Response.json({ network: "testnet", escrowContractId: `C${"A".repeat(55)}` });
      }
      if (path.startsWith("/tasks?mine=agent")) {
        return Response.json(submitted ? [] : [task]);
      }
      if (path.startsWith("/tasks?status=open")) {
        return Response.json([]);
      }
      if (path === `/tasks/${task.id}`) {
        return Response.json(task);
      }
      if (path === `/tasks/${task.id}/history`) {
        return Response.json({ submissions: [], reviews: [] });
      }
      if (path === `/tasks/${task.id}/runs`) {
        return Response.json({ ok: true });
      }
      if (path === `/tasks/${task.id}/submissions` && init?.method === "POST") {
        if (failSubmission) {
          failSubmission = false;
          return Response.json(
            {
              error: {
                code: "BAD_REQUEST",
                message: "simulated non-retryable abort before submit",
              },
            },
            { status: 400 },
          );
        }
        return Response.json({
          id: "sub_1",
          status: "pending_chain",
          verification: { matches: true },
        });
      }
      if (path === `/tasks/${task.id}/chain-ops`) {
        submitted = true;
        return Response.json({ id: "op_1", status: "confirmed", txHash: "tx_confirmed_1" });
      }
      return Response.json({}, { status: 404 });
    });

    const execute = vi
      .fn()
      .mockRejectedValueOnce(new SandboxError("crashed", "transient worker exit"))
      .mockResolvedValue({
        output: { groups: { a: 1 } },
        evidence: {
          executor: "test",
          specSha256: "a".repeat(64),
          outputSha256: "b".repeat(64),
          startedAt: "2026-12-20T00:00:00.000Z",
          finishedAt: "2026-12-20T00:00:01.000Z",
          durationMs: 10,
        },
      });

    const stateDir = tempDir;
    const makeAgent = async () => {
      const agent = new ReferenceAgent({
        apiUrl: "http://test",
        apiKey: "afk_test",
        signer: keypairSigner(payout.secret()),
        minReward: "1",
        stateDir,
        maxExecutionAttempts: 3,
        retryPolicy: {
          baseDelayMs: 5_000,
          maxDelayMs: 30_000,
          backoffMultiplier: 2,
          jitterRatio: 0,
        },
        maxFeeStroops: 50_000_000n,
        executors: { "csv-aggregate": { ...csvAggregateExecutor, execute } },
        log: (e) => logs.push(e),
      });
      await agent.init();
      return agent;
    };

    // Pass 1: transient execution failure schedules retry backoff (5s)
    const a1 = await makeAgent();
    await a1.runOnce();
    expect(execute).toHaveBeenCalledTimes(1);
    const status1 = await readAgentStatus(tempDir);
    expect(status1?.counters.retriesScheduled).toBe(1);
    expect(status1?.activeCheckpoints[0]?.stage).toBe("retry_scheduled");

    // Pass 2 immediately (before 5s elapsed): deferred by backoff, executor NOT called
    await a1.runOnce();
    expect(execute).toHaveBeenCalledTimes(1);
    expect(logs.some((l) => l.event === "retry_backoff_active")).toBe(true);

    // Advance 6s -> Pass 3 executes, saves "executed" checkpoint, then fails on API submit
    vi.setSystemTime(Date.now() + 6_000);
    await a1.runOnce();
    expect(execute).toHaveBeenCalledTimes(2);
    expect(a1.getStatus().activeCheckpoints[0]?.stage).toBe("executed");
    expect(a1.getStatus().activeCheckpoints[0]?.hasCachedResult).toBe(true);

    // Simulate process restart: Pass 4 resumes directly from "executed" checkpoint WITHOUT re-running executor!
    const a2 = await makeAgent();
    await a2.runOnce();
    expect(execute).toHaveBeenCalledTimes(2);
    expect(a2.getStatus().counters.checkpointsResumed).toBe(1);
    expect(a2.getStatus().counters.tasksCompleted).toBe(1);
    expect(a2.getStatus().activeCheckpoints).toEqual([]);
    expect(logs.some((l) => l.event === "checkpoint_resumed")).toBe(true);
  });

  it("applies exponential backoff in runForever on consecutive API pass failures", async () => {
    tempDir = await mkdtemp(join(tmpdir(), "agent-forever-backoff-"));
    const payout = Keypair.random();
    let passCount = 0;
    const waits: number[] = [];
    const controller = new AbortController();

    vi.stubGlobal("fetch", async (url: string) => {
      const path = new URL(url).pathname;
      if (path === "/me") {
        return Response.json({
          kind: "agent",
          agent: {
            id: "agt_2",
            name: "backoff-agent",
            payout_address: payout.publicKey(),
            capabilities: [],
          },
        });
      }
      if (path === "/config") {
        return Response.json({ network: "testnet", escrowContractId: `C${"A".repeat(55)}` });
      }
      passCount += 1;
      if (passCount <= 2) {
        return Response.json({ error: { code: "BAD", message: "down" } }, { status: 400 });
      }
      return Response.json([]);
    });

    const agent = new ReferenceAgent({
      apiUrl: "http://test",
      apiKey: "afk_test",
      signer: keypairSigner(payout.secret()),
      minReward: "1",
      stateDir: tempDir,
      maxExecutionAttempts: 2,
      retryPolicy: { baseDelayMs: 2_000, maxDelayMs: 10_000, backoffMultiplier: 2, jitterRatio: 0 },
      maxFeeStroops: 50_000_000n,
      wait: async (ms) => {
        waits.push(ms);
        if (waits.length >= 3) controller.abort();
      },
      log: () => {},
    });
    await agent.init();
    await agent.runForever(1, controller.signal);

    // Failures 1 & 2 back off to 2000ms and 4000ms; pass 3 succeeds and returns to 1000ms poll interval
    expect(waits).toEqual([2000, 4000, 1000]);
    expect(agent.getStatus().state).toBe("stopped");
    expect(agent.getStatus().counters.passFailures).toBe(2);
    expect(agent.getStatus().consecutivePassFailures).toBe(0);
  });
});
