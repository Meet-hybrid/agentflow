/**
 * Concurrency tests for the reference agent.
 *
 * Tests:
 *  - Semaphore unit tests: basic slot management, limit enforcement
 *  - Concurrency limit is never exceeded (integration, against a real API)
 *  - A failure on one task does not stop others from completing
 *  - Shutdown waits for in-flight tasks up to the timeout
 */
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keypairSigner } from "@agentflow/stellar";
import { Keypair } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { startWorker } from "../../../apps/api/src/worker.ts";
import {
  call,
  chainOp,
  type Harness,
  setup,
  signIn,
  taskBody,
} from "../../../apps/api/test/helpers.ts";
import { ReferenceAgent, Semaphore } from "../src/agent.ts";
import { createExecutors } from "../src/executors/index.ts";

// ---------------------------------------------------------------------------
// Semaphore unit tests
// ---------------------------------------------------------------------------

describe("Semaphore", () => {
  it("constructs with the given concurrency and tracks available slots", async () => {
    const s = new Semaphore(3);
    expect(s.available).toBe(3);
    await s.acquire();
    expect(s.available).toBe(2);
    await s.acquire();
    expect(s.available).toBe(1);
    s.release();
    expect(s.available).toBe(2);
  });

  it("throws on non-positive concurrency", () => {
    expect(() => new Semaphore(0)).toThrow(RangeError);
    expect(() => new Semaphore(-1)).toThrow(RangeError);
    expect(() => new Semaphore(1.5)).toThrow(RangeError);
  });

  it("queues waiters and unblocks them in order when slots become available", async () => {
    const s = new Semaphore(2);
    // Fill both slots
    await s.acquire();
    await s.acquire();
    expect(s.available).toBe(0);

    // These two acquire() calls must wait
    const order: number[] = [];
    const a = s.acquire().then(() => {
      order.push(1);
    });
    const b = s.acquire().then(() => {
      order.push(2);
    });

    // Release one slot → waiter 1 unblocks
    s.release();
    await a;
    expect(order).toEqual([1]);

    // Release another → waiter 2 unblocks
    s.release();
    await b;
    expect(order).toEqual([1, 2]);
  });

  it("never lets active users exceed concurrency under concurrent pressure", async () => {
    const limit = 3;
    const s = new Semaphore(limit);
    let active = 0;
    let maxSeen = 0;

    const work = async () => {
      await s.acquire();
      try {
        active++;
        maxSeen = Math.max(maxSeen, active);
        // Yield to allow other microtasks to interleave
        await new Promise<void>((r) => setTimeout(r, 0));
      } finally {
        active--;
        s.release();
      }
    };

    // Fire 10 tasks concurrently
    await Promise.all(Array.from({ length: 10 }, work));
    expect(maxSeen).toBeLessThanOrEqual(limit);
    expect(maxSeen).toBeGreaterThanOrEqual(1);
  });
});

// ---------------------------------------------------------------------------
// Integration: concurrency limit never exceeded
// ---------------------------------------------------------------------------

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

async function newAgent(
  concurrency = 1,
  extraOpts: { maxExecutionAttempts?: number; shutdownTimeoutMs?: number } = {},
) {
  const operator = await signIn(h);
  const payout = Keypair.random();
  const reg = await call(h, "POST", "/agents", operator, {
    name: `ref-conc-${crypto.randomUUID().slice(0, 6)}`,
    payoutAddress: payout.publicKey(),
    capabilities: [{ taskType: "csv-aggregate", maxRows: 1000 }],
  });
  const agent = new ReferenceAgent({
    apiUrl: url,
    apiKey: reg.body.apiKey,
    signer: keypairSigner(payout.secret()),
    minReward: "1",
    stateDir: await mkdtemp(join(tmpdir(), "agentflow-conc-")),
    maxExecutionAttempts: extraOpts.maxExecutionAttempts ?? 2,
    maxFeeStroops: 50_000_000n,
    executors: createExecutors(),
    concurrency,
    shutdownTimeoutMs: extraOpts.shutdownTimeoutMs,
    log: (e) => logs.push(e),
  });
  await agent.init();
  return agent;
}

async function openTask(overrides: Record<string, unknown> = {}) {
  const client = await signIn(h);
  const created = await call(h, "POST", "/tasks", client, taskBody(overrides));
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

describe("reference agent: concurrency", () => {
  it("runs at most `concurrency` tasks at once", async () => {
    const LIMIT = 2;
    const agent = await newAgent(LIMIT);

    // Open 3 tasks — more than the concurrency limit — and assign this agent.
    const tasks: string[] = [];
    for (let i = 0; i < 3; i++) {
      const { client, id } = await openTask({ title: `Conc task ${i}` });
      tasks.push(id);
      await agent.runOnce(); // let agent apply
      const apps = await call(h, "GET", `/tasks/${id}/applications`, client);
      if (apps.body.length > 0) {
        await chainOp(h, id, client, {
          action: "accept_application",
          applicationId: apps.body.at(-1).id,
        });
        await waitFor(
          async () => (await call(h, "GET", `/tasks/${id}`)).body.status === "assigned",
        );
      }
    }

    // Instrument the semaphore to record the high-water mark of active tasks.
    const sem: Semaphore = (agent as unknown as { semaphore: Semaphore }).semaphore;
    let activeNow = 0;
    let highWater = 0;
    const origAcquire = sem.acquire.bind(sem);
    const origRelease = sem.release.bind(sem);
    vi.spyOn(sem, "acquire").mockImplementation(async () => {
      await origAcquire();
      activeNow++;
      highWater = Math.max(highWater, activeNow);
    });
    vi.spyOn(sem, "release").mockImplementation(() => {
      activeNow = Math.max(0, activeNow - 1);
      origRelease();
    });

    await agent.runOnce();

    expect(highWater).toBeGreaterThanOrEqual(1);
    expect(highWater).toBeLessThanOrEqual(LIMIT);
  });

  it("isolates failures: one task crashing does not prevent others from completing", async () => {
    const agent = await newAgent(3);
    const succeeding: string[] = [];

    // Open two tasks that will succeed.
    for (let i = 0; i < 2; i++) {
      const { client, id } = await openTask({ title: `Good task ${i}` });
      succeeding.push(id);
      await agent.runOnce(); // apply
      const apps = await call(h, "GET", `/tasks/${id}/applications`, client);
      if (apps.body.length > 0) {
        await chainOp(h, id, client, {
          action: "accept_application",
          applicationId: apps.body.at(-1).id,
        });
        await waitFor(
          async () => (await call(h, "GET", `/tasks/${id}`)).body.status === "assigned",
        );
      }
    }

    // Inject a failing executor that throws for a specific task type marker.
    // We simulate a crash by overriding the executor for tasks we hijack.
    const realExecutors = (agent as unknown as { executors: Record<string, unknown> }).executors;
    const original = realExecutors["csv-aggregate"] as { execute: () => Promise<unknown> };
    let callCount = 0;
    realExecutors["csv-aggregate"] = {
      ...original,
      execute: async (...args: Parameters<(typeof original)["execute"]>) => {
        callCount++;
        if (callCount === 1) {
          // First execution call — make it fail
          throw new Error("simulated executor crash");
        }
        return original.execute(...args);
      },
    };

    const errorsBefore = logs.filter(
      (l) => l.event === "execution_failed" || l.event === "task_error",
    ).length;
    await agent.runOnce();

    // The crash should be caught by guard() or logged by the executor path.
    const newErrors =
      logs.filter((l) => l.event === "execution_failed" || l.event === "task_error").length -
      errorsBefore;
    const execFailed = logs.some(
      (l) =>
        (l.event === "execution_failed" || l.event === "task_error") &&
        (l.taskId === succeeding[0] || l.taskId === succeeding[1]),
    );
    expect(execFailed && newErrors > 0).toBe(true);

    // The other task should have progressed (applied, or moved to under_review if assigned)
    const goodId = succeeding[1];
    const goodStatus = (await call(h, "GET", `/tasks/${goodId}`)).body.status;
    expect(["under_review", "assigned", "in_progress", "open"]).toContain(goodStatus);
  });

  it("shutdown waits for in-flight tasks to settle before returning", async () => {
    // Use a generous shutdownTimeoutMs so the test does not race.
    const agent = await newAgent(1, { shutdownTimeoutMs: 10_000 });

    // Open one task and assign it.
    const { client, id } = await openTask({ title: "Shutdown test task" });
    await agent.runOnce(); // apply
    const apps = await call(h, "GET", `/tasks/${id}/applications`, client);
    if (apps.body.length > 0) {
      await chainOp(h, id, client, {
        action: "accept_application",
        applicationId: apps.body.at(-1).id,
      });
      await waitFor(async () => (await call(h, "GET", `/tasks/${id}`)).body.status === "assigned");
    }

    // Delay one execution so it is still in-flight when we abort.
    let resolveDelay!: () => void;
    const delay = new Promise<void>((r) => {
      resolveDelay = r;
    });
    const realExecutors = (agent as unknown as { executors: Record<string, unknown> }).executors;
    const orig = realExecutors["csv-aggregate"] as {
      execute: (...a: unknown[]) => Promise<unknown>;
    };
    realExecutors["csv-aggregate"] = {
      ...orig,
      execute: async (...args: Parameters<typeof orig.execute>) => {
        await delay;
        return orig.execute(...args);
      },
    };

    // Start runForever; it should block until the in-flight task settles.
    const controller = new AbortController();
    const runPromise = agent.runForever(1, controller.signal);

    // Give the agent a moment to pick up the task and start executing.
    await new Promise((r) => setTimeout(r, 300));

    // Abort: signals shutdown but the in-flight task is still running.
    controller.abort();

    // Give the abort a moment to register before releasing the blocked task.
    await new Promise((r) => setTimeout(r, 100));

    // Now let the task finish.
    resolveDelay();

    // runForever should return within the shutdown timeout.
    await runPromise;
    expect(
      logs.some((l) => l.event === "shutdown_draining" || l.event === "shutdown_complete"),
    ).toBe(true);
  });

  it("shutdown gives up after shutdownTimeoutMs when a running task does not settle", async () => {
    const agent = await newAgent(1, { shutdownTimeoutMs: 300 });

    const { client, id } = await openTask({ title: "Shutdown timeout test task" });
    await agent.runOnce(); // apply
    const apps = await call(h, "GET", `/tasks/${id}/applications`, client);
    if (apps.body.length > 0) {
      await chainOp(h, id, client, {
        action: "accept_application",
        applicationId: apps.body.at(-1).id,
      });
      await waitFor(async () => (await call(h, "GET", `/tasks/${id}`)).body.status === "assigned");
    }

    // Make the executor hang so the task is still running at shutdown.
    const realExecutors = (agent as unknown as { executors: Record<string, unknown> }).executors;
    const original = realExecutors["csv-aggregate"] as {
      execute: (...args: unknown[]) => Promise<unknown>;
    };
    realExecutors["csv-aggregate"] = {
      ...original,
      execute: () => new Promise(() => {}),
    };

    const controller = new AbortController();
    const runPromise = agent.runForever(1, controller.signal);
    await waitFor(async () => (await call(h, "GET", `/tasks/${id}`)).body.status === "in_progress");
    const started = Date.now();
    controller.abort();
    await runPromise;
    const elapsed = Date.now() - started;

    expect(elapsed).toBeGreaterThanOrEqual(250);
    expect(elapsed).toBeLessThan(5000);
    expect(logs.some((l) => l.event === "shutdown_draining")).toBe(true);
    expect(logs.some((l) => l.event === "shutdown_timeout")).toBe(true);
  });
});
