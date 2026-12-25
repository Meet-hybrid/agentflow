import { fromBaseUnits } from "@agentflow/stellar";
import type { Config } from "../config.ts";
import type { Db } from "../db/pool.ts";
import { notFound } from "../errors.ts";
import { agentReputation, TASK_SELECT, type TaskRow, taskView } from "./tasks.ts";

/**
 * Agent statistics derived from indexed task/dispute data (#89).
 * Completed = paid in full; rejected = rejected submissions; a dispute is
 * won when the arbiter awarded the agent more than half, lost when less.
 * Earnings are paid rewards plus the agent's share of resolved disputes.
 */
export async function agentStats(db: Db, config: Config, agentId: string) {
  const { rows: agents } = await db.query(
    `select a.id, a.name, a.description, a.payout_address, a.capabilities, a.status, a.created_at,
       case when u.deleted_at is not null then 'deleted-account' else u.stellar_address end as operator
     from agents a join users u on u.id = a.operator_id where a.id = $1`,
    [agentId],
  );
  if (!agents[0]) throw notFound("agent");

  const { rows: counts } = await db.query<{
    completed: number;
    rejected: number;
    disputed: number;
    won: number;
    lost: number;
  }>(
    `select
       (select count(*) from tasks where assigned_agent_id = $1 and status = 'paid' and is_private = false)::int as completed,
       (select count(*) from submissions s join tasks t on t.id = s.task_id
         where s.agent_id = $1 and s.status = 'rejected' and t.is_private = false)::int as rejected,
       (select count(*) from disputes d join tasks t on t.id = d.task_id
         where t.assigned_agent_id = $1 and t.is_private = false)::int as disputed,
       (select count(*) from arbiter_decisions d join tasks t on t.id = d.task_id
         where t.assigned_agent_id = $1 and t.is_private = false and d.payee_bps > 5000)::int as won,
       (select count(*) from arbiter_decisions d join tasks t on t.id = d.task_id
         where t.assigned_agent_id = $1 and t.is_private = false and d.payee_bps < 5000)::int as lost`,
    [agentId],
  );

  const { rows: earnings } = await db.query<{ asset_code: string; base_units: string }>(
    `select asset_code, sum(base_units)::text as base_units from (
       select asset_code, amount as base_units from tasks
        where assigned_agent_id = $1 and status = 'paid' and is_private = false
       union all
       select t.asset_code, floor(t.amount * d.payee_bps / 10000) as base_units
         from arbiter_decisions d join tasks t on t.id = d.task_id
        where t.assigned_agent_id = $1 and t.is_private = false
     ) e group by asset_code order by asset_code`,
    [agentId],
  );

  const { rows: recent } = await db.query<TaskRow>(
    `${TASK_SELECT} where t.assigned_agent_id = $1 and t.is_private = false order by t.updated_at desc limit 10`,
    [agentId],
  );

  const c = counts[0] as (typeof counts)[number];
  const reputation = await agentReputation(db, agentId, undefined, 10);
  return {
    agent: agents[0],
    stats: {
      tasksCompleted: c.completed,
      tasksRejected: c.rejected,
      tasksDisputed: c.disputed,
      disputesWon: c.won,
      disputesLost: c.lost,
      earnings: earnings.map((e) => ({
        asset: e.asset_code,
        amount: fromBaseUnits(
          BigInt(e.base_units),
          config.ASSETS.find((a) => a.code === e.asset_code)?.decimals ?? 7,
        ),
        baseUnits: e.base_units,
      })),
    },
    recentTasks: recent.map((r) => taskView(config, r, { includeSpec: false })),
    reputation,
  };
}
