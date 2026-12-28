import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { setup } from "../test/helpers.ts";
import { CapturingLog } from "../test/worker-helpers.ts";
import { MetricsRegistry, metrics, withSpan } from "./services/metrics.ts";
import { reconcileTasks } from "./worker.ts";

describe("MetricsRegistry & tracing (#229)", () => {
  it("renders Prometheus text exposition format with counters, gauges, and histograms", () => {
    const registry = new MetricsRegistry();
    registry.reconcileCycles.inc({ mode: "worker" });
    registry.reconcileDifferences.inc(undefined, 2);
    registry.reconcileLagLedgers.set(12);
    registry.reconcileDuration.observe(0.25);
    registry.txSubmissions.inc({ outcome: "confirmed" });
    registry.workerRestarts.inc();
    registry.workerQueueDepth.set(3, { queue: "submitted" });

    const text = registry.renderPrometheus();
    assert.match(text, /# TYPE agentflow_reconcile_cycles_total counter/);
    assert.match(text, /agentflow_reconcile_cycles_total\{mode="worker"\} 1/);
    assert.match(text, /agentflow_reconcile_differences_total 2/);
    assert.match(text, /agentflow_reconcile_lag_ledgers 12/);
    assert.match(text, /agentflow_reconcile_duration_seconds_count 1/);
    assert.match(text, /agentflow_tx_submissions_total\{outcome="confirmed"\} 1/);
    assert.match(text, /agentflow_worker_restarts_total 1/);
    assert.match(text, /agentflow_worker_queue_depth\{queue="submitted"\} 3/);
  });

  it("propagates traceId into structured span logs", async () => {
    const logged: Array<Record<string, unknown>> = [];
    const log = {
      info(obj: unknown, msg?: string) {
        logged.push({ ...(obj as Record<string, unknown>), msg });
      },
    };
    const out = await withSpan(
      log,
      "task.reconcile",
      async (ctx) => {
        assert.ok(ctx.traceId.length > 0);
        return 42;
      },
      "trace-abc-123",
    );
    assert.equal(out, 42);
    assert.equal(logged.length, 2);
    assert.equal(logged[0]?.traceId, "trace-abc-123");
    assert.equal(logged[1]?.traceId, "trace-abc-123");
    assert.equal(logged[1]?.span, "task.reconcile");
  });
});

it("scrapes the worker cycle counter and trace emitted by a real reconciliation", async () => {
  const h = await setup();
  try {
    const log = new CapturingLog();
    const before = metrics.reconcileCycles.get({ mode: "worker" });
    await reconcileTasks({ db: h.db, chain: h.chain, log });
    const response = await h.app.inject({ method: "GET", url: "/metrics" });
    assert.equal(response.statusCode, 200);
    assert.match(String(response.headers["content-type"]), /text\/plain/);
    assert.ok(
      response.body.includes(`agentflow_reconcile_cycles_total{mode="worker"} ${before + 1}\n`),
    );
    assert.ok(log.entries[0]?.obj.traceId);
    assert.equal(log.entries[0]?.obj.traceId, log.entries.at(-1)?.obj.traceId);
  } finally {
    await h.close();
  }
});
