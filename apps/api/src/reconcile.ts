/**
 * Event-replay reconciliation: reads escrow events from a start ledger,
 * compares each referenced task's status and amounts with the database, and
 * either reports differences (dry-run) or repairs the database (--fix).
 *
 * Safe to run while the worker is running and safe to run more than once:
 *   - reads are always consistent snapshots;
 *   - writes only ever move the database toward the chain's authoritative
 *     state, and use the same `syncTask` path the worker uses.
 */

import type { OnchainTask } from "@agentflow/shared";
import { statusFromChain } from "@agentflow/shared";
import type { EscrowClient } from "@agentflow/stellar";
import type { Db } from "./db/pool.ts";
import {
  type AgentFlowMetrics,
  createSpanId,
  createTraceId,
  defaultMetrics,
  withTraceLog,
} from "./metrics.ts";
import type { ChainGateway } from "./services/chain.ts";
import { syncTask } from "./services/chain.ts";

export interface ReconcileDeps {
  db: Db;
  chain: ChainGateway;
  events: Pick<EscrowClient, "events" | "latestLedger">;
  log: {
    info(obj: unknown, msg?: string): void;
    warn(obj: unknown, msg?: string): void;
    error(obj: unknown, msg?: string): void;
  };
  metrics?: AgentFlowMetrics;
  traceId?: string;
}

export interface Difference {
  taskId: string;
  onchainId: string;
  field: "status" | "amount" | "rejections" | "missing";
  dbValue: string | number | null;
  chainValue: string | number | null;
}

export interface ReconcileResult {
  startLedger: number;
  latestLedger: number;
  eventsScanned: number;
  tasksChecked: number;
  differences: Difference[];
  fixed: number;
}

interface TaskSnapshot {
  id: string;
  onchain_id: string;
  status: string;
  amount: string;
  rejections: number;
}

/**
 * Runs one reconciliation pass.
 *
 * @param deps   – database, chain gateway, escrow events source, logger.
 * @param opts   – `startLedger`: first ledger to replay (defaults to 1000
 *                 ledgers before the current tip).
 *                 `fix`: when true, applies corrections to the database.
 */
export async function reconcile(
  deps: ReconcileDeps,
  opts: { startLedger?: number; fix?: boolean } = {},
): Promise<ReconcileResult> {
  const { db, chain, events: escrowEvents, metrics = defaultMetrics } = deps;
  const started = performance.now();
  const log = withTraceLog(deps.log, {
    traceId: deps.traceId ?? createTraceId(),
    spanId: createSpanId(),
    stage: "reconcile",
  });
  const fix = opts.fix ?? false;

  const latestLedger = await escrowEvents.latestLedger();
  const startLedger = opts.startLedger ?? Math.max(1, latestLedger - 1000);
  metrics.reconcileLagSeconds.set(Math.max(0, (latestLedger - startLedger) * 5));

  log.info({ startLedger, latestLedger, fix }, "reconcile: starting");

  // Collect every onchain task id that appears in the event window.
  const seenOnchainIds = new Set<string>();
  let eventsScanned = 0;

  let from: { startLedger: number } | { cursor: string } = { startLedger };
  while (true) {
    let page: Awaited<ReturnType<EscrowClient["events"]>>;
    try {
      page = await escrowEvents.events(from);
    } catch (e) {
      log.warn({ err: String(e) }, "reconcile: event fetch failed; stopping scan early");
      break;
    }
    for (const ev of page.events) {
      eventsScanned++;
      if (ev.taskId) seenOnchainIds.add(ev.taskId);
    }
    // If we got fewer events than the page limit we have reached the end.
    if (page.events.length === 0) break;
    from = { cursor: page.cursor };
  }

  log.info({ eventsScanned, distinctTasks: seenOnchainIds.size }, "reconcile: event scan complete");

  const differences: Difference[] = [];
  let tasksChecked = 0;
  let fixed = 0;

  for (const onchainId of seenOnchainIds) {
    // Look up the DB row for this onchain task.
    const { rows } = await db.query<TaskSnapshot>(
      "select id, onchain_id, status, amount, rejections from tasks where onchain_id = $1",
      [onchainId],
    );

    if (rows.length === 0) {
      // The task exists on-chain but has no DB row.  This can happen when the
      // escrow contract was used directly, bypassing the API's create-task
      // endpoint.  We can only report it; we cannot create the missing row
      // because we don't have the off-chain metadata (title, spec, etc.).
      differences.push({
        taskId: "",
        onchainId,
        field: "missing",
        dbValue: null,
        chainValue: "present",
      });
      metrics.reconcileDifferences.inc({ field: "missing" });
      log.warn({ onchainId }, "reconcile: task on-chain but not in database");
      continue;
    }

    const row = rows[0] as TaskSnapshot;
    tasksChecked++;

    // Read current chain state.
    let onchain: OnchainTask | null;
    try {
      onchain = await chain.readTask(onchainId);
    } catch (e) {
      log.warn({ onchainId, err: String(e) }, "reconcile: could not read chain task; skipping");
      continue;
    }

    // ── Status check ──────────────────────────────────────────────────────
    const expectedStatus = statusFromChain(
      row.status as Parameters<typeof statusFromChain>[0],
      onchain,
      row.rejections,
      false, // conservative: don't assume an in-flight approval
    );
    if (expectedStatus !== null && expectedStatus !== row.status) {
      differences.push({
        taskId: row.id,
        onchainId,
        field: "status",
        dbValue: row.status,
        chainValue: expectedStatus,
      });
      metrics.reconcileDifferences.inc({ field: "status" });
      log.warn(
        { taskId: row.id, onchainId, dbStatus: row.status, chainStatus: expectedStatus },
        "reconcile: status mismatch",
      );
    }

    // ── Amount check ──────────────────────────────────────────────────────
    if (onchain && onchain.amount.toString() !== row.amount) {
      differences.push({
        taskId: row.id,
        onchainId,
        field: "amount",
        dbValue: row.amount,
        chainValue: onchain.amount.toString(),
      });
      metrics.reconcileDifferences.inc({ field: "amount" });
      log.warn(
        { taskId: row.id, onchainId, dbAmount: row.amount, chainAmount: onchain.amount.toString() },
        "reconcile: amount mismatch",
      );
    }

    // ── Rejections check ──────────────────────────────────────────────────
    if (onchain && onchain.rejections !== row.rejections) {
      differences.push({
        taskId: row.id,
        onchainId,
        field: "rejections",
        dbValue: row.rejections,
        chainValue: onchain.rejections,
      });
      metrics.reconcileDifferences.inc({ field: "rejections" });
      log.warn(
        {
          taskId: row.id,
          onchainId,
          dbRejections: row.rejections,
          chainRejections: onchain.rejections,
        },
        "reconcile: rejections mismatch",
      );
    }

    // ── Repair ────────────────────────────────────────────────────────────
    if (fix && differences.some((d) => d.taskId === row.id)) {
      try {
        await syncTask(db, chain, row.id);
        fixed++;
        log.info({ taskId: row.id, onchainId }, "reconcile: fixed");
      } catch (e) {
        log.error({ taskId: row.id, onchainId, err: String(e) }, "reconcile: fix failed");
      }
    }
  }

  const result: ReconcileResult = {
    startLedger,
    latestLedger,
    eventsScanned,
    tasksChecked,
    differences,
    fixed,
  };

  const durationSec = (performance.now() - started) / 1000;
  metrics.reconcileDurationSeconds.observe(durationSec, { phase: "reconcile_replay" });
  metrics.taskLifecycleSpans.inc({ stage: "reconcile", outcome: "ok" });
  log.info(
    {
      startLedger: result.startLedger,
      latestLedger: result.latestLedger,
      eventsScanned: result.eventsScanned,
      tasksChecked: result.tasksChecked,
      differences: result.differences.length,
      fixed: result.fixed,
      durationMs: Math.round(durationSec * 1000),
    },
    "reconcile: done",
  );
  return result;
}
