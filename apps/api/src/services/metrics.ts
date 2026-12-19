import {
  type PlatformMetrics,
  TASK_STATUSES,
  TASK_TYPES,
  type TaskStatus,
  type TaskType,
} from "@agentflow/shared";
import type { Db } from "../db/pool.ts";

const CHAIN_OP_METRIC_STATUSES = [
  "prepared",
  "submitted",
  "confirmed",
  "failed",
  "expired",
  "superseded",
] as const;
type ChainOpMetricStatus = (typeof CHAIN_OP_METRIC_STATUSES)[number];

const ACTIVE_TASK_STATUSES: readonly TaskStatus[] = [
  "open",
  "assigned",
  "in_progress",
  "submitted",
  "under_review",
  "approved",
  "rejected",
  "disputed",
];

const STALE_SUBMITTED_SECONDS = 10 * 60;
const WORKER_HEALTHY_WINDOW_MS = 60_000;

const ratio = (part: number, whole: number) => (whole > 0 ? part / whole : 0);

const iso = (value: Date | string | null | undefined): string | null =>
  value == null ? null : new Date(value).toISOString();

export async function platformMetrics(db: Db): Promise<PlatformMetrics> {
  const [
    taskStatusRows,
    taskTypeRows,
    disputeRows,
    agentStatusRows,
    agentTaskRows,
    chainOpRows,
    staleRows,
    workerRows,
    indexerRows,
  ] = await Promise.all([
    db.query<{ status: TaskStatus; count: number }>(
      "select status, count(*)::int as count from tasks group by status",
    ),
    db.query<{ task_type: TaskType; count: number }>(
      "select task_type, count(*)::int as count from tasks group by task_type",
    ),
    db.query<{ count: number }>(
      `select count(distinct id)::int as count from (
         select id from tasks where status in ('disputed', 'resolved')
         union
         select task_id as id from disputes
       ) d`,
    ),
    db.query<{ status: string; count: number }>(
      "select status, count(*)::int as count from agents group by status",
    ),
    db.query<{ assigned: number; completed: number }>(
      `select
         count(*) filter (where assigned_agent_id is not null)::int as assigned,
         count(*) filter (where assigned_agent_id is not null and status = 'paid')::int as completed
       from tasks`,
    ),
    db.query<{ status: ChainOpMetricStatus; count: number }>(
      "select status, count(*)::int as count from chain_ops group by status",
    ),
    db.query<{ count: number }>(
      `select count(*)::int as count from chain_ops
       where status = 'submitted'
         and coalesce(submitted_at, updated_at) < now() - make_interval(secs => $1)`,
      [STALE_SUBMITTED_SECONDS],
    ),
    db.query<{ last_iteration_at: Date | null }>(
      "select last_iteration_at from worker_state where id = 'default'",
    ),
    db.query<{ cursor: string | null; ledger: number | null; updated_at: Date | null }>(
      "select cursor, ledger, updated_at from indexer_state where key = 'escrow'",
    ),
  ]);

  const byStatus = Object.fromEntries(TASK_STATUSES.map((s) => [s, 0])) as Record<
    TaskStatus,
    number
  >;
  for (const row of taskStatusRows.rows) byStatus[row.status] = row.count;
  const taskTotal = Object.values(byStatus).reduce((sum, n) => sum + n, 0);

  const byType = Object.fromEntries(TASK_TYPES.map((t) => [t, 0])) as Record<TaskType, number>;
  for (const row of taskTypeRows.rows) byType[row.task_type] = row.count;

  const activeTasks = ACTIVE_TASK_STATUSES.reduce((sum, s) => sum + byStatus[s], 0);
  const disputedTasks = disputeRows.rows[0]?.count ?? 0;

  const agentsByStatus = new Map(agentStatusRows.rows.map((r) => [r.status, r.count]));
  const activeAgents = agentsByStatus.get("active") ?? 0;
  const suspendedAgents = agentsByStatus.get("suspended") ?? 0;
  const agentTotal = activeAgents + suspendedAgents;
  const assignedTasks = agentTaskRows.rows[0]?.assigned ?? 0;
  const completedTasks = agentTaskRows.rows[0]?.completed ?? 0;

  const chainOps = Object.fromEntries(CHAIN_OP_METRIC_STATUSES.map((s) => [s, 0])) as Record<
    ChainOpMetricStatus,
    number
  >;
  for (const row of chainOpRows.rows) chainOps[row.status] = row.count;
  const chainOpTotal = Object.values(chainOps).reduce((sum, n) => sum + n, 0);
  const finalizedOps = chainOps.confirmed + chainOps.failed + chainOps.expired;
  const staleSubmittedOps = staleRows.rows[0]?.count ?? 0;

  const lastIterationAt = workerRows.rows[0]?.last_iteration_at ?? null;
  const indexer = indexerRows.rows[0];
  const lastActivity = Math.max(
    lastIterationAt ? new Date(lastIterationAt).getTime() : -Infinity,
    indexer?.updated_at ? new Date(indexer.updated_at).getTime() : -Infinity,
  );
  const healthy =
    Number.isFinite(lastActivity) &&
    Date.now() - lastActivity <= WORKER_HEALTHY_WINDOW_MS &&
    staleSubmittedOps === 0;

  return {
    generatedAt: new Date().toISOString(),
    tasks: {
      total: taskTotal,
      byStatus,
      byType,
      active: activeTasks,
      completionRate: ratio(byStatus.paid, taskTotal),
      disputeRate: ratio(disputedTasks, taskTotal),
    },
    agents: {
      total: agentTotal,
      active: activeAgents,
      suspended: suspendedAgents,
      assignedTasks,
      completedTasks,
      completionRate: ratio(completedTasks, assignedTasks),
    },
    worker: {
      chainOps: {
        total: chainOpTotal,
        ...chainOps,
      },
      staleSubmittedOps,
      confirmationRate: ratio(chainOps.confirmed, finalizedOps),
      lastIterationAt: iso(lastIterationAt),
      indexer: {
        cursor: indexer?.cursor ?? null,
        ledger: indexer?.ledger ?? null,
        updatedAt: iso(indexer?.updated_at),
      },
      healthy,
    },
  };
}
