/**
 * Background reconciliation:
 *  - polls submitted transactions until the network gives a final answer;
 *  - expires prepared transactions nobody signed;
 *  - indexes escrow events and re-syncs the tasks they mention;
 *  - periodically re-syncs every non-terminal task from the contract.
 */
import type { EscrowClient } from "@agentflow/stellar";
import type { FastifyBaseLogger } from "fastify";
import { type Db, withTx } from "./db/pool.ts";
import {
  type AgentFlowMetrics,
  createSpanId,
  createTraceId,
  defaultMetrics,
  withTraceLog,
} from "./metrics.ts";
import { recordArbiterDecision } from "./services/arbiter.ts";
import {
  type ChainGateway,
  type ChainOpRow,
  notifyOperation,
  pollOp,
  syncTask,
} from "./services/chain.ts";
import { recordEvent } from "./services/tasks.ts";

export interface WorkerDeps {
  db: Db;
  chain: ChainGateway;
  events?: Pick<EscrowClient, "events" | "latestLedger">;
  /** Configured arbiter; Resolved events are recorded against this address. */
  arbiterAddress?: string;
  log: Pick<FastifyBaseLogger, "info" | "warn" | "error">;
  /** Optional Prometheus metrics collector (defaults to process-wide registry). */
  metrics?: AgentFlowMetrics;
  /** Optional correlation trace ID propagated into worker logs. */
  traceId?: string;
}

export async function pollSubmittedOps({
  db,
  chain,
  log,
  metrics = defaultMetrics,
  traceId,
}: WorkerDeps) {
  const started = performance.now();
  const tlog = withTraceLog(log, {
    traceId: traceId ?? createTraceId(),
    spanId: createSpanId(),
    stage: "poll_ops",
  });
  const { rows } = await db.query<ChainOpRow>(
    "select * from chain_ops where status = 'submitted' order by submitted_at limit 50",
  );
  metrics.workerQueueDepth.set(rows.length, { queue: "submitted_ops" });
  let finished = 0;
  for (const op of rows) {
    // One op's failure (e.g. a DB error finalising it) must not starve the
    // rest of the batch; it stays submitted and is retried next pass.
    try {
      if (await pollOp(db, chain, op, tlog, metrics)) finished++;
    } catch (e) {
      metrics.workerCycles.inc({ phase: "poll_ops", outcome: "error" });
      tlog.warn({ opId: op.id, err: String(e) }, "poll failed");
    }
  }
  const durationSec = (performance.now() - started) / 1000;
  metrics.reconcileDurationSeconds.observe(durationSec, { phase: "poll_ops" });
  metrics.workerCycles.inc({ phase: "poll_ops", outcome: "ok" });
  return { checked: rows.length, finished };
}

export async function expirePreparedOps({ db, metrics = defaultMetrics }: WorkerDeps) {
  const started = performance.now();
  const { rows } = await db.query<ChainOpRow>(
    "select * from chain_ops where status = 'prepared' and max_time < now()",
  );
  metrics.workerQueueDepth.set(rows.length, { queue: "prepared_expired_ops" });
  let expired = 0;
  for (const op of rows) {
    await withTx(db, async (tx) => {
      const { rowCount } = await tx.query(
        "update chain_ops set status = 'expired', finished_at = now(), updated_at = now() where id = $1 and status = 'prepared'",
        [op.id],
      );
      if (rowCount) {
        await recordEvent(tx, {
          taskId: op.task_id,
          actor: { type: "chain" },
          action: "prepared_expired",
          detail: { opId: op.id, txHash: op.tx_hash },
        });
        await notifyOperation(tx, op, "expired");
        metrics.txSubmissions.inc({ action: op.action, outcome: "expired" });
        expired++;
      }
    });
  }
  metrics.reconcileDurationSeconds.observe((performance.now() - started) / 1000, {
    phase: "expire_ops",
  });
  metrics.workerCycles.inc({ phase: "expire_ops", outcome: "ok" });
  return expired;
}

export async function reconcileTasks(
  { db, chain, log, metrics = defaultMetrics, traceId }: WorkerDeps,
  staleSeconds = 60,
) {
  const started = performance.now();
  const tlog = withTraceLog(log, {
    traceId: traceId ?? createTraceId(),
    spanId: createSpanId(),
    stage: "reconcile",
  });
  const { rows } = await db.query<{ id: string }>(
    `select id from tasks
     where status not in ('paid', 'resolved', 'refunded', 'cancelled')
       and (last_synced_at is null or last_synced_at < now() - make_interval(secs => $1))
     order by last_synced_at nulls first limit 25`,
    [staleSeconds],
  );
  metrics.workerQueueDepth.set(rows.length, { queue: "stale_tasks" });
  for (const { id } of rows) {
    await syncTask(db, chain, id).catch((e: unknown) => {
      metrics.workerCycles.inc({ phase: "reconcile_tasks", outcome: "error" });
      tlog.warn({ taskId: id, err: String(e) }, "sync failed");
    });
  }
  const durationSec = (performance.now() - started) / 1000;
  metrics.reconcileDurationSeconds.observe(durationSec, { phase: "reconcile_tasks" });
  metrics.workerCycles.inc({ phase: "reconcile_tasks", outcome: "ok" });
  metrics.taskLifecycleSpans.inc({ stage: "reconcile", outcome: "ok" });
  return rows.length;
}

export async function indexEvents({
  db,
  chain,
  events,
  log,
  arbiterAddress,
  metrics = defaultMetrics,
  traceId,
}: WorkerDeps) {
  if (!events) return 0;
  const started = performance.now();
  const tlog = withTraceLog(log, {
    traceId: traceId ?? createTraceId(),
    spanId: createSpanId(),
    stage: "index_events",
  });
  const { rows } = await db.query<{ cursor: string | null; ledger: number | null }>(
    "select cursor, ledger from indexer_state where key = 'escrow'",
  );
  const state = rows[0];
  const from = state?.cursor
    ? { cursor: state.cursor }
    : { startLedger: Math.max(1, (await events.latestLedger()) - 1000) };
  let page: Awaited<ReturnType<EscrowClient["events"]>>;
  try {
    page = await events.events(from);
  } catch (e) {
    // The cursor may have fallen out of the RPC retention window; restart near
    // the tip. Periodic reconciliation covers anything skipped.
    metrics.workerCycles.inc({ phase: "index_events", outcome: "error" });
    tlog.warn({ err: String(e) }, "event fetch failed; resetting cursor");
    await db.query("delete from indexer_state where key = 'escrow'");
    return 0;
  }
  const touched = new Set<string>();
  // The page and the cursor advance atomically: a crash mid-page rolls both
  // back, so the restart re-fetches the same page (inserts are idempotent).
  await withTx(db, async (tx) => {
    for (const e of page.events) {
      await tx.query(
        `insert into chain_events (id, ledger, tx_hash, name, onchain_task_id, data)
         values ($1, $2, $3, $4, $5, $6) on conflict (id) do nothing`,
        [e.id, e.ledger, e.txHash, e.name, e.taskId, JSON.stringify(e.data)],
      );
      if (arbiterAddress) await recordArbiterDecision(tx, e, arbiterAddress);
      if (e.taskId) touched.add(e.taskId);
    }
    await tx.query(
      `insert into indexer_state (key, cursor, ledger, updated_at) values ('escrow', $1, $2, now())
       on conflict (key) do update set cursor = excluded.cursor, ledger = excluded.ledger, updated_at = now()`,
      [page.cursor, page.latestLedger],
    );
  });
  if (state?.ledger !== null && state?.ledger !== undefined && page.latestLedger >= state.ledger) {
    // Approximate Stellar 5s ledger close time for reconciliation lag gauge.
    metrics.reconcileLagSeconds.set(Math.max(0, (page.latestLedger - state.ledger) * 5));
  } else {
    metrics.reconcileLagSeconds.set(0);
  }
  for (const onchainId of touched) {
    const { rows: tasks } = await db.query<{ id: string }>(
      "select id from tasks where onchain_id = $1",
      [onchainId],
    );
    for (const t of tasks) await syncTask(db, chain, t.id).catch(() => {});
  }
  metrics.reconcileDurationSeconds.observe((performance.now() - started) / 1000, {
    phase: "index_events",
  });
  metrics.workerCycles.inc({ phase: "index_events", outcome: "ok" });
  return page.events.length;
}

export function startWorker(deps: WorkerDeps, intervalMs = 4000) {
  const metrics = deps.metrics ?? defaultMetrics;
  metrics.workerRestarts.inc();
  let stopped = false;
  let tick = 0;
  const loop = async () => {
    while (!stopped) {
      const traceId = createTraceId();
      const iterationDeps: WorkerDeps = { ...deps, metrics, traceId };
      const tlog = withTraceLog(deps.log, {
        traceId,
        spanId: createSpanId(),
        stage: "reconcile",
      });
      try {
        await pollSubmittedOps(iterationDeps);
        await expirePreparedOps(iterationDeps);
        if (tick % 3 === 0) await indexEvents(iterationDeps);
        if (tick % 5 === 0) await reconcileTasks(iterationDeps);
        metrics.workerCycles.inc({ phase: "iteration", outcome: "ok" });
      } catch (e) {
        metrics.workerCycles.inc({ phase: "iteration", outcome: "error" });
        metrics.workerRestarts.inc();
        tlog.error({ err: String(e) }, "worker iteration failed");
      }
      tick++;
      await new Promise((r) => setTimeout(r, intervalMs));
    }
  };
  const finished = loop();
  // Resolves once the in-flight iteration (if any) has completed.
  return async () => {
    stopped = true;
    await finished;
  };
}
