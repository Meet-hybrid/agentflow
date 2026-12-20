import type { Db, Tx } from "../db/pool.ts";

export interface IndexedEvent {
  id: string;
  ledger: number;
  txHash: string;
  name: string;
  taskId: string | null;
  data: unknown;
}

function payeeBps(data: unknown): number | null {
  if (!data || typeof data !== "object") return null;
  const d = data as Record<string, unknown>;
  const raw = d.payee_bps ?? d.payeeBps;
  const n = typeof raw === "bigint" ? Number(raw) : Number(raw);
  return Number.isInteger(n) && n >= 0 && n <= 10_000 ? n : null;
}

/**
 * Records a `Resolved` escrow event as an arbiter decision. Called only from
 * the indexer with chain events — never from a client request. Replaying the
 * same event is a no-op (unique chain_event_id).
 */
export async function recordArbiterDecision(
  db: Db | Tx,
  event: IndexedEvent,
  arbiterAddress: string,
): Promise<boolean> {
  if (event.name !== "Resolved") return false;
  const bps = payeeBps(event.data);
  if (bps === null) return false;
  const { rows } = await db.query<{ id: string }>("select id from tasks where onchain_id = $1", [
    event.taskId,
  ]);
  const { rowCount } = await db.query(
    `insert into arbiter_decisions
       (chain_event_id, task_id, onchain_task_id, arbiter_address, payee_bps, ledger, tx_hash)
     values ($1, $2, $3, $4, $5, $6, $7)
     on conflict (chain_event_id) do nothing`,
    [event.id, rows[0]?.id ?? null, event.taskId, arbiterAddress, bps, event.ledger, event.txHash],
  );
  return (rowCount ?? 0) > 0;
}

export async function listArbiterDecisions(
  db: Db,
  q: { task?: string; arbiter?: string; limit: number },
) {
  const where: string[] = ["coalesce(t.is_private, false) = false"];
  const args: unknown[] = [];
  const arg = (v: unknown) => {
    args.push(v);
    return `$${args.length}`;
  };
  if (q.task) where.push(`d.task_id = ${arg(q.task)}`);
  if (q.arbiter) where.push(`d.arbiter_address = ${arg(q.arbiter)}`);
  const { rows } = await db.query(
    `select d.id, d.task_id, d.onchain_task_id, d.arbiter_address, d.payee_bps,
            d.ledger, d.tx_hash, d.decided_at, t.title as task_title
     from arbiter_decisions d left join tasks t on t.id = d.task_id
     ${where.length ? `where ${where.join(" and ")}` : ""}
     order by d.decided_at desc, d.ledger desc limit ${arg(q.limit)}`,
    args,
  );
  return rows;
}
