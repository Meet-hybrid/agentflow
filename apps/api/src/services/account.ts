import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { AccountDeletionBlocker } from "@agentflow/shared";
import type { UserPrincipal } from "../auth.ts";
import type { Config } from "../config.ts";
import { type Db, type Tx, withTx } from "../db/pool.ts";
import { badRequest, conflict, notFound } from "../errors.ts";
import { TASK_SELECT, type TaskRow, taskView } from "./tasks.ts";
import { listTemplates } from "./templates.ts";

export const DELETED_ACCOUNT_MARKER = "deleted-account";
const DELETION_CODE_TTL_MS = 15 * 60 * 1000;

const sha256 = (value: string) => createHash("sha256").update(value).digest();

export function publicAddress(address: string, deletedAt?: Date | string | null): string {
  if (deletedAt || address.startsWith("deleted:")) return DELETED_ACCOUNT_MARKER;
  return address;
}

export async function exportAccountData(db: Db, config: Config, user: UserPrincipal) {
  const { rows: profiles } = await db.query<{
    id: string;
    address: string;
    createdAt: Date;
  }>(
    `select id, stellar_address as address, created_at as "createdAt"
     from users where id = $1 and deleted_at is null`,
    [user.id],
  );
  const profile = profiles[0];
  if (!profile) throw notFound("user");

  const { rows: agents } = await db.query<{
    id: string;
    name: string;
    description: string;
    payoutAddress: string;
    capabilities: unknown;
    status: string;
    createdAt: Date;
    updatedAt: Date;
  }>(
    `select id, name, description, payout_address as "payoutAddress", capabilities, status,
       created_at as "createdAt", updated_at as "updatedAt"
     from agents where operator_id = $1 order by created_at asc`,
    [user.id],
  );

  const { rows: agentKeys } = await db.query<{
    id: string;
    agentId: string;
    prefix: string;
    label: string;
    scopes: string[];
    createdAt: Date;
    lastUsedAt: Date | null;
    revokedAt: Date | null;
  }>(
    `select k.id, k.agent_id as "agentId", k.prefix, k.label, k.scopes,
       k.created_at as "createdAt", k.last_used_at as "lastUsedAt", k.revoked_at as "revokedAt"
     from agent_keys k
     join agents a on a.id = k.agent_id
     where a.operator_id = $1
     order by k.created_at asc`,
    [user.id],
  );

  const keysByAgent = new Map<string, Omit<(typeof agentKeys)[number], "agentId">[]>();
  for (const key of agentKeys) {
    const list = keysByAgent.get(key.agentId) ?? [];
    list.push({
      id: key.id,
      prefix: key.prefix,
      label: key.label,
      scopes: key.scopes,
      createdAt: key.createdAt,
      lastUsedAt: key.lastUsedAt,
      revokedAt: key.revokedAt,
    });
    keysByAgent.set(key.agentId, list);
  }

  const { rows: taskRows } = await db.query<TaskRow>(
    `${TASK_SELECT} where t.client_id = $1 order by t.created_at asc`,
    [user.id],
  );

  const { rows: applications } = await db.query(
    `select ap.id, ap.task_id as "taskId", ap.agent_id as "agentId", ap.message, ap.status,
       ap.created_at as "createdAt"
     from applications ap
     join agents a on a.id = ap.agent_id
     where a.operator_id = $1
     order by ap.created_at asc`,
    [user.id],
  );

  const { rows: submissions } = await db.query(
    `select s.id, s.task_id as "taskId", s.agent_id as "agentId", s.attempt, s.output,
       s.evidence, s.output_sha256 as "outputSha256", s.digest, s.verification, s.status,
       s.created_at as "createdAt"
     from submissions s
     join agents a on a.id = s.agent_id
     where a.operator_id = $1
     order by s.created_at asc`,
    [user.id],
  );

  const templates = await listTemplates(db, user);

  const { rows: reviews } = await db.query(
    `select id, task_id as "taskId", agent_id as "agentId", rating, feedback, reply,
       reply_at as "replyAt", created_at as "createdAt", updated_at as "updatedAt"
     from agent_reviews
     where reviewer_id = $1
     order by created_at asc`,
    [user.id],
  );

  const { rows: notifications } = await db.query(
    `select id::text as id, task_id as "taskId", type, title, body,
       created_at as "createdAt", read_at as "readAt"
     from notifications
     where recipient_id = $1
     order by id asc`,
    [user.id],
  );

  return {
    exportedAt: new Date().toISOString(),
    profile: {
      id: profile.id,
      address: profile.address,
      createdAt: profile.createdAt.toISOString(),
    },
    agents: agents.map((a) => ({
      ...a,
      createdAt: a.createdAt.toISOString(),
      updatedAt: a.updatedAt.toISOString(),
      keys: (keysByAgent.get(a.id) ?? []).map((k) => ({
        ...k,
        createdAt: k.createdAt.toISOString(),
        lastUsedAt: k.lastUsedAt?.toISOString() ?? null,
        revokedAt: k.revokedAt?.toISOString() ?? null,
      })),
    })),
    tasks: taskRows.map((row) => taskView(config, row, { includeSpec: true })),
    applications,
    submissions,
    templates,
    reviews,
    notifications,
  };
}

export async function getDeletionBlockers(
  db: Db | Tx,
  userId: string,
): Promise<AccountDeletionBlocker[]> {
  const blockers: AccountDeletionBlocker[] = [];

  const { rows: activeAgents } = await db.query<{ id: string; name: string }>(
    "select id, name from agents where operator_id = $1 and status = 'active' order by created_at asc",
    [userId],
  );
  for (const agent of activeAgents) {
    blockers.push({
      type: "active_agent",
      id: agent.id,
      reason: `Agent "${agent.name}" is still active`,
    });
  }

  const { rows: openTasks } = await db.query<{ id: string; title: string; status: string }>(
    `select id, title, status from tasks
     where (client_id = $1 or assigned_agent_id in (select id from agents where operator_id = $1))
       and status in ('open', 'assigned', 'in_progress', 'submitted', 'under_review', 'approved', 'rejected', 'disputed')
     order by created_at asc`,
    [userId],
  );
  for (const task of openTasks) {
    blockers.push({
      type: "open_task",
      id: task.id,
      reason: `Task "${task.title}" is still ${task.status}`,
    });
    if (
      task.status === "submitted" ||
      task.status === "under_review" ||
      task.status === "approved"
    ) {
      blockers.push({
        type: "unpaid_reward",
        id: task.id,
        reason: `Reward for task "${task.title}" (${task.status}) is unpaid`,
      });
    }
  }

  const { rows: pendingOps } = await db.query<{ id: string; action: string; status: string }>(
    `select id, action, status from chain_ops
     where status in ('prepared', 'submitted')
       and (
         (requested_by_type = 'user' and requested_by_id = $1)
         or (requested_by_type = 'agent' and requested_by_id in (select id from agents where operator_id = $1))
         or task_id in (select id from tasks where client_id = $1)
       )
     order by created_at asc`,
    [userId],
  );
  for (const op of pendingOps) {
    blockers.push({
      type: "pending_chain_op",
      id: op.id,
      reason: `Chain operation "${op.action}" is ${op.status}`,
    });
  }

  const { rows: openDisputes } = await db.query<{ id: string; taskId: string }>(
    `select d.id, d.task_id as "taskId"
     from disputes d
     join tasks t on t.id = d.task_id
     where d.status = 'open'
       and (
         t.client_id = $1
         or t.assigned_agent_id in (select id from agents where operator_id = $1)
         or d.opened_by_id = $1
       )
     order by d.created_at asc`,
    [userId],
  );
  for (const dispute of openDisputes) {
    blockers.push({
      type: "open_dispute",
      id: dispute.id,
      reason: `Dispute on task ${dispute.taskId} is still open`,
    });
  }

  return blockers;
}

export async function requestAccountDeletion(db: Db, user: UserPrincipal) {
  const blockers = await getDeletionBlockers(db, user.id);
  if (blockers.length > 0) {
    throw conflict(
      "ACCOUNT_DELETE_BLOCKED",
      "resolve all account blockers before requesting deletion",
      { blockers },
    );
  }

  const code = randomBytes(4).toString("hex").toUpperCase();
  const expiresAt = new Date(Date.now() + DELETION_CODE_TTL_MS);

  await withTx(db, async (tx) => {
    await tx.query(
      `update account_deletion_requests
       set cancelled_at = now()
       where user_id = $1 and confirmed_at is null and cancelled_at is null`,
      [user.id],
    );
    await tx.query(
      `insert into account_deletion_requests (user_id, code_hash, expires_at)
       values ($1, $2, $3)`,
      [user.id, sha256(code), expiresAt],
    );
  });

  return { code, expiresAt: expiresAt.toISOString() };
}

export async function confirmAccountDeletion(db: Db, user: UserPrincipal, code: string) {
  const normalized = code.trim().toUpperCase();
  return withTx(db, async (tx) => {
    const { rows: users } = await tx.query<{ id: string }>(
      "select id from users where id = $1 and deleted_at is null for update",
      [user.id],
    );
    if (!users[0]) throw notFound("user");

    const { rows: requests } = await tx.query<{
      id: string;
      codeHash: Buffer;
      expiresAt: Date;
    }>(
      `select id, code_hash as "codeHash", expires_at as "expiresAt"
       from account_deletion_requests
       where user_id = $1 and cancelled_at is null and confirmed_at is null
       order by created_at desc limit 1 for update`,
      [user.id],
    );
    const reqRow = requests[0];
    if (!reqRow || reqRow.expiresAt.getTime() <= Date.now()) {
      throw badRequest("invalid or expired deletion code");
    }

    const candidate = sha256(normalized);
    if (
      candidate.length !== reqRow.codeHash.length ||
      !timingSafeEqual(candidate, reqRow.codeHash)
    ) {
      throw badRequest("invalid or expired deletion code");
    }

    const blockers = await getDeletionBlockers(tx, user.id);
    if (blockers.length > 0) {
      throw conflict(
        "ACCOUNT_DELETE_BLOCKED",
        "resolve all account blockers before confirming deletion",
        { blockers },
      );
    }

    await tx.query("update account_deletion_requests set confirmed_at = now() where id = $1", [
      reqRow.id,
    ]);
    await tx.query("delete from sessions where user_id = $1", [user.id]);
    await tx.query(
      `update agent_keys set revoked_at = now()
       where agent_id in (select id from agents where operator_id = $1) and revoked_at is null`,
      [user.id],
    );
    await tx.query("delete from task_templates where owner_id = $1", [user.id]);
    await tx.query("delete from notifications where recipient_id = $1", [user.id]);
    await tx.query(
      `delete from agents a
       where a.operator_id = $1
         and not exists (select 1 from tasks t where t.assigned_agent_id = a.id)
         and not exists (select 1 from applications ap where ap.agent_id = a.id)
         and not exists (select 1 from submissions s where s.agent_id = a.id)
         and not exists (select 1 from agent_reviews r where r.agent_id = a.id)
         and not exists (select 1 from agent_runs ar where ar.agent_id = a.id)`,
      [user.id],
    );
    await tx.query(
      `update agents
       set name = 'deleted-agent-' || left(id::text, 8),
           description = '',
           status = 'suspended',
           updated_at = now()
       where operator_id = $1`,
      [user.id],
    );
    await tx.query(
      `update users
       set stellar_address = 'deleted:' || id::text,
           deleted_at = now()
       where id = $1`,
      [user.id],
    );

    return { ok: true, deletedAccountMarker: DELETED_ACCOUNT_MARKER };
  });
}
