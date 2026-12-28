import type {
  DisputeCaseSubmission,
  DisputeCaseView,
  DisputeEvidenceLink,
} from "@agentflow/shared";
import { fromBaseUnits } from "@agentflow/stellar";
import type { Principal } from "../auth.ts";
import type { Config } from "../config.ts";
import { type Db, type Tx, withTx } from "../db/pool.ts";
import { conflict, forbidden, notFound } from "../errors.ts";
import { getTask, lockTask, recordEvent, roleOn, type TaskRow } from "./tasks.ts";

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

interface DisputeCaseRow {
  task_id: string;
  client_statement: string | null;
  client_links: DisputeEvidenceLink[] | null;
  client_updated_at: Date | null;
  payee_statement: string | null;
  payee_links: DisputeEvidenceLink[] | null;
  payee_updated_at: Date | null;
}

interface DisputeMetaRow {
  reason: string;
  status: "open" | "resolved";
  created_at: Date;
  resolved_at: Date | null;
}

function buildDisputeCaseView(
  config: Config,
  task: TaskRow,
  dispute: DisputeMetaRow | null,
  evidence: DisputeCaseRow | null,
  onchainEvidenceDigest: string | null,
  viewerRole: "client" | "agent" | "arbiter",
): DisputeCaseView {
  const asset = config.ASSETS.find((a) => a.code === task.asset_code);
  const myParty = viewerRole === "client" ? "client" : viewerRole === "agent" ? "payee" : null;
  const locked = task.status === "resolved" || dispute?.status === "resolved";
  const canEdit = myParty !== null && task.status === "disputed" && !locked;
  return {
    task: {
      id: task.id,
      title: task.title,
      status: task.status,
      taskType: task.task_type,
      reward: {
        asset: task.asset_code,
        amount: fromBaseUnits(BigInt(task.amount), asset?.decimals ?? 7),
      },
      deadline: task.deadline.toISOString(),
      onchainId: task.onchain_id,
      client: { id: task.client_id, address: task.client_address },
      assignedAgent: task.assigned_agent_id
        ? {
            id: task.assigned_agent_id,
            name: task.assigned_agent_name,
            payoutAddress: task.payee_address,
          }
        : null,
    },
    disputedAt: dispute?.created_at.toISOString() ?? null,
    resolvedAt: dispute?.resolved_at?.toISOString() ?? null,
    disputeStatus: dispute?.status ?? null,
    disputeReason: dispute?.reason ?? null,
    onchainEvidenceDigest,
    client: {
      statement: evidence?.client_statement ?? null,
      links: Array.isArray(evidence?.client_links) ? evidence.client_links : [],
      updatedAt: evidence?.client_updated_at?.toISOString() ?? null,
    },
    payee: {
      statement: evidence?.payee_statement ?? null,
      links: Array.isArray(evidence?.payee_links) ? evidence.payee_links : [],
      updatedAt: evidence?.payee_updated_at?.toISOString() ?? null,
    },
    myParty,
    canEdit,
    locked,
  };
}

async function latestDisputeMeta(db: Db | Tx, taskId: string): Promise<DisputeMetaRow | null> {
  const { rows } = await db.query<DisputeMetaRow>(
    `select reason, status, created_at, resolved_at
     from disputes where task_id = $1 order by created_at desc limit 1`,
    [taskId],
  );
  return rows[0] ?? null;
}

async function latestEvidenceDigest(db: Db | Tx, taskId: string): Promise<string | null> {
  const { rows } = await db.query<{ digest: string }>(
    `select digest from submissions
     where task_id = $1 and status in ('submitted', 'approved', 'rejected')
     order by attempt desc limit 1`,
    [taskId],
  );
  if (rows[0]) return rows[0].digest;
  const fallback = await db.query<{ digest: string }>(
    `select digest from submissions where task_id = $1 order by attempt desc limit 1`,
    [taskId],
  );
  return fallback.rows[0]?.digest ?? null;
}

/**
 * Returns the structured dispute case view for a task. Only the arbiter, the
 * client, and the assigned payee (agent key or operator) may read it; every
 * other caller receives 404.
 */
export async function getDisputeCase(
  db: Db,
  config: Config,
  who: Principal,
  taskId: string,
): Promise<DisputeCaseView> {
  const task = await getTask(db, taskId);
  const role = roleOn(config, task, who);
  if (role !== "client" && role !== "agent" && role !== "arbiter") {
    throw notFound("dispute case");
  }
  const [dispute, evidenceRow, digest] = await Promise.all([
    latestDisputeMeta(db, taskId),
    db
      .query<DisputeCaseRow>("select * from dispute_cases where task_id = $1", [taskId])
      .then((r) => r.rows[0] ?? null),
    latestEvidenceDigest(db, taskId),
  ]);
  if (!dispute && task.status !== "disputed" && task.status !== "resolved") {
    throw notFound("dispute case");
  }
  return buildDisputeCaseView(config, task, dispute, evidenceRow, digest, role);
}

/**
 * Submits or updates the calling party's statement and evidence links while
 * the task is disputed. Rejected after resolution (or in any other state).
 * Records a history event without copying statement text.
 */
export async function upsertDisputeCase(
  db: Db,
  config: Config,
  who: Principal,
  taskId: string,
  input: DisputeCaseSubmission,
): Promise<DisputeCaseView> {
  return withTx(db, async (tx) => {
    const task = await lockTask(tx, taskId);
    const role = roleOn(config, task, who);
    if (role === "arbiter") throw forbidden("only dispute parties may submit evidence");
    if (role !== "client" && role !== "agent") throw notFound("dispute case");
    if (role === "agent" && !task.assigned_agent_id) throw notFound("dispute case");

    const dispute = await latestDisputeMeta(tx, taskId);
    if (task.status === "resolved" || dispute?.status === "resolved") {
      throw conflict("DISPUTE_LOCKED", "dispute is resolved; evidence can no longer be changed");
    }
    if (task.status !== "disputed") {
      throw conflict("INVALID_STATE", "evidence can only be submitted while the task is disputed");
    }

    const party = role === "client" ? "client" : "payee";
    const existing = await tx.query<DisputeCaseRow>(
      "select * from dispute_cases where task_id = $1 for update",
      [taskId],
    );
    const row = existing.rows[0];
    const isEdit =
      party === "client" ? Boolean(row?.client_statement) : Boolean(row?.payee_statement);
    const linksJson = JSON.stringify(input.links);

    const updated =
      party === "client"
        ? await tx.query<DisputeCaseRow>(
            `insert into dispute_cases (task_id, client_statement, client_links, client_updated_at, updated_at)
             values ($1, $2, $3::jsonb, now(), now())
             on conflict (task_id) do update set
               client_statement = excluded.client_statement,
               client_links = excluded.client_links,
               client_updated_at = now(),
               updated_at = now()
             returning *`,
            [taskId, input.statement, linksJson],
          )
        : await tx.query<DisputeCaseRow>(
            `insert into dispute_cases (task_id, payee_statement, payee_links, payee_updated_at, updated_at)
             values ($1, $2, $3::jsonb, now(), now())
             on conflict (task_id) do update set
               payee_statement = excluded.payee_statement,
               payee_links = excluded.payee_links,
               payee_updated_at = now(),
               updated_at = now()
             returning *`,
            [taskId, input.statement, linksJson],
          );

    await recordEvent(tx, {
      taskId,
      actor: who.kind === "agent" ? { type: "agent", id: who.id } : { type: "user", id: who.id },
      action: isEdit ? "dispute_evidence_updated" : "dispute_evidence_submitted",
      detail: {
        party,
        linkCount: input.links.length,
        hasHashes: input.links.some((l) => Boolean(l.sha256)),
        statementLength: input.statement.length,
      },
    });

    const digest = await latestEvidenceDigest(tx, taskId);
    return buildDisputeCaseView(config, task, dispute, updated.rows[0] ?? null, digest, role);
  });
}

/** Open disputes enriched with structured case details for the arbiter view. */
export async function listOpenDisputesWithCases(db: Db, config: Config) {
  const { rows } = await db.query<{
    id: string;
    task_id: string;
    reason: string;
    opened_by_type: string;
    created_at: Date;
    title: string;
    amount: string;
    asset_code: string;
    onchain_id: string;
    client_statement: string | null;
    client_links: DisputeEvidenceLink[] | null;
    client_updated_at: Date | null;
    payee_statement: string | null;
    payee_links: DisputeEvidenceLink[] | null;
    payee_updated_at: Date | null;
    onchain_evidence_digest: string | null;
  }>(
    `select d.id, d.task_id, d.reason, d.opened_by_type, d.created_at,
            t.title, t.amount, t.asset_code, t.onchain_id,
            dc.client_statement, dc.client_links, dc.client_updated_at,
            dc.payee_statement, dc.payee_links, dc.payee_updated_at,
            (select s.digest from submissions s where s.task_id = t.id order by s.attempt desc limit 1) as onchain_evidence_digest
     from disputes d
     join tasks t on t.id = d.task_id
     left join dispute_cases dc on dc.task_id = d.task_id
     where d.status = 'open'
     order by d.created_at`,
  );
  return rows.map((r) => {
    const asset = config.ASSETS.find((a) => a.code === r.asset_code);
    return {
      id: r.id,
      task_id: r.task_id,
      reason: r.reason,
      opened_by_type: r.opened_by_type,
      created_at: r.created_at.toISOString(),
      title: r.title,
      amount: r.amount,
      asset_code: r.asset_code,
      formatted_amount: fromBaseUnits(BigInt(r.amount), asset?.decimals ?? 7),
      onchain_id: r.onchain_id,
      onchain_evidence_digest: r.onchain_evidence_digest,
      case: {
        client: {
          statement: r.client_statement,
          links: Array.isArray(r.client_links) ? r.client_links : [],
          updatedAt: r.client_updated_at?.toISOString() ?? null,
        },
        payee: {
          statement: r.payee_statement,
          links: Array.isArray(r.payee_links) ? r.payee_links : [],
          updatedAt: r.payee_updated_at?.toISOString() ?? null,
        },
      },
    };
  });
}
