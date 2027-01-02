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
import { recordArbiterDecision } from "./services/arbiter.ts";
import {
  type ChainGateway,
  type ChainOpRow,
  notifyOperation,
  pollOp,
  syncTasks,
} from "./services/chain.ts";
import { deliverEmails, type EmailConfig } from "./services/email.ts";
import { metrics, withSpan } from "./services/metrics.ts";
import { recordEvent } from "./services/tasks.ts";
import {
  deliverPendingWebhooks,
  deliverWebhook,
  deliverWebhookDeliveries,
  deliverWebhooks,
  flushWebhooks,
  processWebhook,
  processWebhookDeliveries,
  processWebhookDelivery,
  processWebhooks,
  runWebhooks,
  sendWebhookDeliveries,
  sendWebhooks,
} from "./services/webhooks.ts";

export {
  deliverPendingWebhooks,
  deliverWebhook,
  deliverWebhookDeliveries,
  deliverWebhooks,
  flushWebhooks,
  processWebhook,
  processWebhookDeliveries,
  processWebhookDelivery,
  processWebhooks,
  runWebhooks,
  sendWebhookDeliveries,
  sendWebhooks,
} from "./services/webhooks.ts";

export interface WorkerDeps {
  db: Db;
  chain: ChainGateway;
  events?: Pick<EscrowClient, "events" | "latestLedger">;
  /** Configured arbiter; Resolved events are recorded against this address. */
  arbiterAddress?: string;
  /** Email provider settings; without them the email channel is off. */
  email?: EmailConfig;
  log: Pick<FastifyBaseLogger, "info" | "warn" | "error">;
}

export async function recordWorkerIteration(db: Db, at = new Date()) {
  await db.query(
    `insert into indexer_state (key, cursor, ledger, updated_at)
     values ('worker', $1, null, now())
     on conflict (key) do update set cursor = excluded.cursor, updated_at = now()`,
    [at.toISOString()],
  );
}

export async function pollSubmittedOps({ db, chain, log }: WorkerDeps) {
  return withSpan(log, "worker.poll_submitted_ops", async (ctx) => {
    const { rows } = await db.query<ChainOpRow & { depth: string }>(
      "select *,count(*) over() as depth from chain_ops where status = 'submitted' order by submitted_at limit 50",
    );
    metrics.workerQueueDepth.set(Number(rows[0]?.depth ?? 0), { queue: "submitted" });
    let finished = 0;
    for (const op of rows) {
      // One op's failure (e.g. a DB error finalising it) must not starve the
      // rest of the batch; it stays submitted and is retried next pass.
      try {
        if (
          await withSpan(
            log,
            "task.confirm",
            () => pollOp(db, chain, op, log),
            op.trace_id ?? ctx.traceId,
          )
        ) {
          finished++;
        }
      } catch (e) {
        log.warn(
          { traceId: op.trace_id ?? ctx.traceId, opId: op.id, err: String(e) },
          "poll failed",
        );
      }
    }
    return { checked: rows.length, finished };
  });
}

export async function expirePreparedOps({ db }: WorkerDeps) {
  const { rows } = await db.query<ChainOpRow>(
    "select * from chain_ops where status = 'prepared' and max_time < now()",
  );
  metrics.workerQueueDepth.set(rows.length, { queue: "prepared" });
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

        expired++;
      }
    });
  }
  if (expired) metrics.txSubmissions.inc({ outcome: "expired" }, expired);
  return expired;
}

export async function reconcileTasks({ db, chain, log }: WorkerDeps, staleSeconds = 60) {
  return withSpan(log, "worker.reconcile_tasks", async (ctx) => {
    const startedAt = Date.now();
    metrics.reconcileCycles.inc({ mode: "worker" });
    const { rows } = await db.query<{ id: string; depth: string }>(
      `select id,count(*) over() as depth from tasks
       where status not in ('paid', 'resolved', 'refunded', 'cancelled')
         and (last_synced_at is null or last_synced_at < now() - make_interval(secs => $1))
       order by last_synced_at nulls first limit 25`,
      [staleSeconds],
    );
    metrics.workerQueueDepth.set(Number(rows[0]?.depth ?? 0), { queue: "stale_tasks" });
    const ids = rows.map((row) => row.id);
    const results = await withSpan(log, "task.reconcile", () => syncTasks(db, chain, ids));
    results.forEach((result, index) => {
      if (result.status === "rejected")
        log.warn(
          { traceId: ctx.traceId, taskId: rows[index]?.id, err: String(result.reason) },
          "sync failed",
        );
    });
    metrics.reconcileDuration.observe((Date.now() - startedAt) / 1000);
    return rows.length;
  });
}

export async function indexEvents({ db, chain, events, log, arbiterAddress }: WorkerDeps) {
  if (!events) return 0;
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
    log.warn({ err: String(e) }, "event fetch failed; resetting cursor");
    await db.query("delete from indexer_state where key = 'escrow'");
    return 0;
  }
  metrics.reconcileLagLedgers.set(
    Math.max(0, page.latestLedger - (state?.ledger ?? from.startLedger ?? page.latestLedger)),
  );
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
  if (touched.size) {
    const { rows: tasks } = await db.query<{ id: string }>(
      "select id from tasks where onchain_id = any($1)",
      [[...touched]],
    );
    await syncTasks(
      db,
      chain,
      tasks.map((task) => task.id),
    );
  }
  return page.events.length;
}

/** Runs one worker job and logs one summary line with its counts and duration. */
async function runJob<T>(
  log: WorkerDeps["log"],
  job: string,
  fn: () => Promise<T>,
  counts: (result: T) => Record<string, number>,
): Promise<void> {
  const startedAt = Date.now();
  const result = await fn();
  log.info(
    { event: "job", job, ...counts(result), durationMs: Date.now() - startedAt },
    "job finished",
  );
}

/** One pass over every worker job; `tick` spaces out the slower ones. */
export async function runWorkerIteration(deps: WorkerDeps, tick: number) {
  const { log } = deps;
  await runJob(
    log,
    "poll_submitted_ops",
    () => pollSubmittedOps(deps),
    (result) => ({ ...result }),
  );
  await runJob(
    log,
    "expire_prepared_ops",
    () => withSpan(log, "worker.expire_prepared_ops", () => expirePreparedOps(deps)),
    (count) => ({ count }),
  );
  await runJob(
    log,
    "deliver_webhooks",
    () => withSpan(log, "worker.deliver_webhooks", () => deliverWebhooks(deps)),
    (result) => ({ ...result }),
  );
  await runJob(
    log,
    "deliver_emails",
    () => withSpan(log, "worker.deliver_emails", () => deliverEmails(deps)),
    (result) => ({ ...result }),
  );
  if (tick % 3 === 0) {
    await runJob(
      log,
      "index_events",
      () => indexEvents(deps),
      (count) => ({ count }),
    );
  }
  if (tick % 5 === 0) {
    await runJob(
      log,
      "reconcile_tasks",
      () => reconcileTasks(deps),
      (count) => ({ count }),
    );
  }
  await recordWorkerIteration(deps.db);
}

export function startWorker(deps: WorkerDeps, intervalMs = 4000) {
  metrics.workerRestarts.inc();
  let stopped = false;
  let tick = 0;
  const loop = async () => {
    while (!stopped) {
      try {
        await runWorkerIteration(deps, tick);
      } catch (e) {
        deps.log.error({ err: String(e) }, "worker iteration failed");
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
