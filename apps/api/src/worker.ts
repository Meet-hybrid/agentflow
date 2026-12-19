/**
 * Background reconciliation:
 *  - polls submitted transactions until the network gives a final answer;
 *  - expires prepared transactions nobody signed;
 *  - indexes escrow events and re-syncs the tasks they mention;
 *  - periodically re-syncs every non-terminal task from the contract.
 */
import { randomUUID } from "node:crypto";
import type { EscrowClient } from "@agentflow/stellar";
import { type Db, withTx } from "./db/pool.ts";
import { type StructuredLogger, sanitizeLogString } from "./observability.ts";
import { recordArbiterDecision } from "./services/arbiter.ts";
import { type ChainGateway, type ChainOpRow, pollOp, syncTask } from "./services/chain.ts";

export interface WorkerLogger {
  info(obj: Record<string, unknown>, msg?: string): void;
  warn(obj: Record<string, unknown>, msg?: string): void;
  error(obj: Record<string, unknown>, msg?: string): void;
  nowMs?: () => number;
}

export interface WorkerDeps {
  db: Db;
  chain: ChainGateway;
  events?: Pick<EscrowClient, "events" | "latestLedger">;
  /** Configured arbiter; Resolved events are recorded against this address. */
  arbiterAddress?: string;
  log: WorkerLogger | Pick<StructuredLogger, "info" | "warn" | "error" | "nowMs">;
}

function nowMs(log: WorkerDeps["log"]): number {
  return "nowMs" in log && typeof log.nowMs === "function" ? log.nowMs() : performance.now();
}

export async function pollSubmittedOps({ db, chain, log }: WorkerDeps) {
  const started = nowMs(log);
  const jobTraceId = randomUUID();
  const { rows } = await db.query<ChainOpRow>(
    "select * from chain_ops where status = 'submitted' order by submitted_at limit 50",
  );
  let finished = 0;
  for (const op of rows) {
    // One op's failure (e.g. a DB error finalising it) must not starve the
    // rest of the batch; it stays submitted and is retried next pass.
    try {
      if (await pollOp(db, chain, op, log, jobTraceId)) finished++;
    } catch (e) {
      log.warn(
        {
          event: "chain_op_poll_failed",
          traceId: op.trace_id ?? jobTraceId,
          job: "poll_submitted_ops",
          opId: op.id,
          taskId: op.task_id,
          txHash: op.tx_hash,
          err: sanitizeLogString(String(e)),
        },
        "poll failed",
      );
    }
  }
  const counts = { checked: rows.length, finished };
  log.info(
    {
      event: "worker_job",
      traceId: jobTraceId,
      job: "poll_submitted_ops",
      counts,
      durationMs: Math.max(0, nowMs(log) - started),
    },
    "worker job completed",
  );
  return counts;
}

export async function expirePreparedOps({ db, log }: WorkerDeps) {
  const started = nowMs(log);
  const jobTraceId = randomUUID();
  const { rowCount } = await db.query(
    "update chain_ops set status = 'expired', finished_at = now(), updated_at = now() where status = 'prepared' and max_time < now()",
  );
  const expired = rowCount ?? 0;
  log.info(
    {
      event: "worker_job",
      traceId: jobTraceId,
      job: "expire_prepared_ops",
      counts: { expired },
      durationMs: Math.max(0, nowMs(log) - started),
    },
    "worker job completed",
  );
  return expired;
}

export async function reconcileTasks({ db, chain, log }: WorkerDeps, staleSeconds = 60) {
  const started = nowMs(log);
  const jobTraceId = randomUUID();
  const { rows } = await db.query<{ id: string }>(
    `select id from tasks
     where status not in ('paid', 'resolved', 'refunded', 'cancelled')
       and (last_synced_at is null or last_synced_at < now() - make_interval(secs => $1))
     order by last_synced_at nulls first limit 25`,
    [staleSeconds],
  );
  for (const { id } of rows) {
    await syncTask(db, chain, id).catch((e: unknown) =>
      log.warn(
        {
          event: "task_sync_failed",
          traceId: jobTraceId,
          job: "reconcile_tasks",
          taskId: id,
          err: sanitizeLogString(String(e)),
        },
        "sync failed",
      ),
    );
  }
  log.info(
    {
      event: "worker_job",
      traceId: jobTraceId,
      job: "reconcile_tasks",
      counts: { synced: rows.length },
      durationMs: Math.max(0, nowMs(log) - started),
    },
    "worker job completed",
  );
  return rows.length;
}

export async function indexEvents({ db, chain, events, log, arbiterAddress }: WorkerDeps) {
  if (!events) return 0;
  const started = nowMs(log);
  const jobTraceId = randomUUID();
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
    log.warn(
      {
        event: "indexer_fetch_failed",
        traceId: jobTraceId,
        job: "index_events",
        err: sanitizeLogString(String(e)),
      },
      "event fetch failed; resetting cursor",
    );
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
  for (const onchainId of touched) {
    const { rows: tasks } = await db.query<{ id: string }>(
      "select id from tasks where onchain_id = $1",
      [onchainId],
    );
    for (const t of tasks) await syncTask(db, chain, t.id).catch(() => {});
  }
  log.info(
    {
      event: "worker_job",
      traceId: jobTraceId,
      job: "index_events",
      counts: { events: page.events.length, tasksTouched: touched.size },
      latestLedger: page.latestLedger,
      durationMs: Math.max(0, nowMs(log) - started),
    },
    "worker job completed",
  );
  return page.events.length;
}

export function startWorker(deps: WorkerDeps, intervalMs = 4000) {
  let stopped = false;
  let tick = 0;
  const loop = async () => {
    while (!stopped) {
      try {
        await pollSubmittedOps(deps);
        await expirePreparedOps(deps);
        if (tick % 3 === 0) await indexEvents(deps);
        if (tick % 5 === 0) await reconcileTasks(deps);
      } catch (e) {
        deps.log.error(
          { event: "worker_iteration_failed", job: "worker_loop", err: e },
          "worker iteration failed",
        );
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
