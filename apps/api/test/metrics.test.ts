import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.ts";
import { loadConfig } from "../src/config.ts";
import type { Db } from "../src/db/pool.ts";
import { createAgentFlowMetrics, PROMETHEUS_CONTENT_TYPE, runWithSpan } from "../src/metrics.ts";
import { reconcile } from "../src/reconcile.ts";
import type { ChainGateway } from "../src/services/chain.ts";
import {
  expirePreparedOps,
  indexEvents,
  pollSubmittedOps,
  reconcileTasks,
  startWorker,
} from "../src/worker.ts";

const CONTRACT_ID = `C${"A".repeat(55)}`;

function makeConfig() {
  return loadConfig({
    DATABASE_URL: "postgres://user:pass@localhost:5432/agentflow",
    ESCROW_CONTRACT_ID: CONTRACT_ID,
    ARBITER_ADDRESS: Keypair.random().publicKey(),
    ASSETS: JSON.stringify([{ code: "XLM", contractId: CONTRACT_ID, decimals: 7 }]),
    SEP10_SERVER_SECRET: Keypair.random().secret(),
    LOG_LEVEL: "silent",
  });
}

describe("worker structured metrics, /metrics Prometheus endpoint, and tracing (#229)", () => {
  it("exposes Prometheus text exposition on GET /metrics and propagates x-trace-id", async () => {
    const metrics = createAgentFlowMetrics();
    metrics.workerCycles.inc({ phase: "poll_ops", outcome: "ok" }, 3);
    metrics.workerQueueDepth.set(2, { queue: "submitted_ops" });
    metrics.reconcileLagSeconds.set(15);
    metrics.reconcileDurationSeconds.observe(0.12, { phase: "poll_ops" });

    const dummyDb = { query: vi.fn(async () => ({ rows: [], rowCount: 0 })) } as unknown as Db;
    const dummyChain = {} as unknown as ChainGateway;
    const app = buildApp({ config: makeConfig(), db: dummyDb, chain: dummyChain, metrics });

    const incomingTrace = "0123456789abcdef0123456789abcdef";
    const res = await app.inject({
      method: "GET",
      url: "/metrics",
      headers: { "x-trace-id": incomingTrace },
    });

    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe(PROMETHEUS_CONTENT_TYPE);
    expect(res.headers["x-trace-id"]).toBe(incomingTrace);
    expect(res.body).toContain("# HELP agentflow_worker_cycles_total");
    expect(res.body).toContain("# TYPE agentflow_worker_cycles_total counter");
    expect(res.body).toContain('agentflow_worker_cycles_total{outcome="ok",phase="poll_ops"} 3');
    expect(res.body).toContain('agentflow_worker_queue_depth{queue="submitted_ops"} 2');
    expect(res.body).toContain("agentflow_reconcile_lag_seconds 15");
    expect(res.body).toContain(
      'agentflow_reconcile_duration_seconds_bucket{phase="poll_ops",le="0.25"} 1',
    );
    expect(res.body).toContain('agentflow_reconcile_duration_seconds_count{phase="poll_ops"} 1');

    await app.close();
  });

  it("increments worker cycle, queue depth, restart, and lag metrics and attaches traceId to logs", async () => {
    const metrics = createAgentFlowMetrics();
    const logEntries: Array<Record<string, unknown>> = [];
    const log = {
      info: (obj: Record<string, unknown>) => logEntries.push(obj),
      warn: (obj: Record<string, unknown>) => logEntries.push(obj),
      error: (obj: Record<string, unknown>) => logEntries.push(obj),
    };

    const db = {
      query: vi.fn(async (sql: string) => {
        if (sql.includes("from indexer_state")) {
          return { rows: [{ cursor: "cur_1", ledger: 100 }], rowCount: 1 };
        }
        return { rows: [], rowCount: 0 };
      }),
      connect: vi.fn(async () => ({
        query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
        release: vi.fn(),
      })),
    } as unknown as Db;

    const chain: ChainGateway = {
      prepare: vi.fn(),
      readTask: vi.fn(async () => null),
      send: vi.fn(),
      outcome: vi.fn(),
    };

    const events = {
      latestLedger: vi.fn(async () => 104),
      events: vi.fn(async () => ({
        events: [],
        cursor: "cur_2",
        latestLedger: 104,
        oldestLedger: 1,
      })),
    };

    const traceId = "abcdef0123456789abcdef0123456789";
    await pollSubmittedOps({ db, chain, log, metrics, traceId });
    await expirePreparedOps({ db, chain, log, metrics, traceId });
    await indexEvents({ db, chain, events, log, metrics, traceId });
    await reconcileTasks({ db, chain, log, metrics, traceId });

    expect(metrics.workerCycles.get({ phase: "poll_ops", outcome: "ok" })).toBe(1);
    expect(metrics.workerCycles.get({ phase: "expire_ops", outcome: "ok" })).toBe(1);
    expect(metrics.workerCycles.get({ phase: "index_events", outcome: "ok" })).toBe(1);
    expect(metrics.workerCycles.get({ phase: "reconcile_tasks", outcome: "ok" })).toBe(1);
    expect(metrics.reconcileLagSeconds.get()).toBe(20); // (104 - 100) * 5s
    expect(metrics.reconcileDurationSeconds.getCount({ phase: "poll_ops" })).toBe(1);

    // Worker loop tracks starts/restarts and completes an iteration cleanly
    const stop = startWorker({ db, chain, events, log, metrics }, 10);
    await new Promise((r) => setTimeout(r, 25));
    await stop();
    expect(metrics.workerRestarts.get()).toBeGreaterThanOrEqual(1);
    expect(metrics.workerCycles.get({ phase: "iteration", outcome: "ok" })).toBeGreaterThanOrEqual(
      1,
    );

    // Tracing span propagates traceId and increments taskLifecycleSpans
    await runWithSpan(
      { stage: "submit", traceId, metrics, log, attrs: { taskId: "t_1" } },
      async () => {},
    );
    expect(metrics.taskLifecycleSpans.get({ stage: "submit", outcome: "ok" })).toBe(1);
    expect(logEntries.some((entry) => entry.traceId === traceId && entry.stage === "submit")).toBe(
      true,
    );
  });

  it("emits reconcile difference counters and traceId logs during event replay reconciliation", async () => {
    const metrics = createAgentFlowMetrics();
    const logEntries: Array<Record<string, unknown>> = [];
    const log = {
      info: (obj: unknown) => logEntries.push(obj as Record<string, unknown>),
      warn: (obj: unknown) => logEntries.push(obj as Record<string, unknown>),
      error: (obj: unknown) => logEntries.push(obj as Record<string, unknown>),
    };

    const db = {
      query: vi.fn(async () => ({ rows: [], rowCount: 0 })),
    } as unknown as Db;

    let called = false;
    const events = {
      latestLedger: vi.fn(async () => 200),
      events: vi.fn(async () => {
        if (called) return { events: [], cursor: "c2", latestLedger: 200, oldestLedger: 1 };
        called = true;
        return {
          events: [
            {
              id: "ev_1",
              ledger: 199,
              txHash: "tx_1",
              name: "Funded",
              taskId: "42",
              data: {},
            },
          ],
          cursor: "c1",
          latestLedger: 200,
          oldestLedger: 1,
        };
      }),
    };

    const traceId = "11112222333344445555666677778888";
    const result = await reconcile(
      { db, chain: {} as ChainGateway, events, log, metrics, traceId },
      { startLedger: 195 },
    );

    expect(result.differences).toHaveLength(1);
    expect(metrics.reconcileDifferences.get({ field: "missing" })).toBe(1);
    expect(metrics.reconcileLagSeconds.get()).toBe(25);
    expect(logEntries.every((entry) => entry.traceId === traceId)).toBe(true);
  });
});
