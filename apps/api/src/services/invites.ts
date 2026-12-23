import type { Principal, UserPrincipal } from "../auth.ts";
import type { Config } from "../config.ts";
import { type Db, type Tx, withTx } from "../db/pool.ts";
import { badRequest, conflict, forbidden, notFound } from "../errors.ts";
import { getTask, lockTask, recordEvent, type TaskRow } from "./tasks.ts";

export interface InvitationRow {
  id: string;
  task_id: string;
  agent_address: string;
  status: "pending" | "accepted" | "declined" | "revoked";
  invited_by: string;
  responded_by: string | null;
  created_at: Date;
  updated_at: Date;
}

export function inviteView(row: InvitationRow) {
  return {
    id: row.id,
    taskId: row.task_id,
    agentAddress: row.agent_address,
    status: row.status,
    createdAt: row.created_at.toISOString(),
    updatedAt: row.updated_at.toISOString(),
  };
}

/**
 * Returns whether `who` is permitted to view `task`.
 * Drafts are visible only to their client. Private tasks are visible only to
 * their client, the arbiter, the assigned agent/operator, or an agent/operator
 * with a non-revoked invitation.
 */
export async function canViewTask(
  db: Db | Tx,
  config: Config,
  task: TaskRow,
  who: Principal | null,
): Promise<boolean> {
  if (task.status === "draft") {
    return Boolean(who?.kind === "user" && who.id === task.client_id);
  }
  if (!task.is_private) return true;
  if (!who) return false;
  if (who.kind === "user") {
    if (
      who.id === task.client_id ||
      who.address === config.ARBITER_ADDRESS ||
      who.id === task.assigned_agent_operator_id
    ) {
      return true;
    }
    if (
      task.task_type === "rubric" &&
      ["submitted", "under_review", "paid"].includes(task.status)
    ) {
      const reviewer = await db.query(
        "select 1 from task_rubrics where task_id = $1 and $2 = any(reviewers)",
        [task.id, who.address],
      );
      if (reviewer.rowCount) return true;
    }
    const { rowCount } = await db.query(
      `select 1 from task_invitations ti
       where ti.task_id = $1 and ti.status <> 'revoked'
         and (
           ti.agent_address = $2
           or exists (
             select 1 from agents a where a.operator_id = $3 and a.payout_address = ti.agent_address
           )
         )
       limit 1`,
      [task.id, who.address, who.id],
    );
    return (rowCount ?? 0) > 0;
  }
  if (task.assigned_agent_id === who.id) return true;
  const { rowCount } = await db.query(
    `select 1 from task_invitations
     where task_id = $1 and agent_address = $2 and status <> 'revoked'
     limit 1`,
    [task.id, who.payoutAddress],
  );
  return (rowCount ?? 0) > 0;
}

export async function requireTaskView(
  db: Db | Tx,
  config: Config,
  who: Principal | null,
  taskId: string,
): Promise<TaskRow> {
  const task = await getTask(db, taskId);
  if (!(await canViewTask(db, config, task, who))) {
    throw notFound("task");
  }
  return task;
}

export async function insertInvitesTx(
  tx: Tx,
  task: TaskRow,
  client: UserPrincipal,
  addresses: string[],
): Promise<InvitationRow[]> {
  if (addresses.includes(client.address)) {
    throw badRequest("cannot invite the task client's own address");
  }
  const { rows: existing } = await tx.query<InvitationRow>(
    "select * from task_invitations where task_id = $1 for update",
    [task.id],
  );
  const byAddress = new Map(existing.map((r) => [r.agent_address, r]));
  const activeCount = existing.filter((r) => r.status !== "revoked").length;
  let addedActive = 0;
  for (const addr of addresses) {
    const prev = byAddress.get(addr);
    if (prev && prev.status !== "revoked") {
      throw conflict("DUPLICATE_INVITE", `address ${addr} is already invited`);
    }
    addedActive++;
  }
  if (activeCount + addedActive > 20) {
    throw conflict("INVITE_LIMIT", "at most 20 agents can be invited to a task");
  }

  const inserted: InvitationRow[] = [];
  for (const addr of addresses) {
    const prev = byAddress.get(addr);
    if (prev) {
      const { rows } = await tx.query<InvitationRow>(
        `update task_invitations
         set status = 'pending', invited_by = $2, responded_by = null, updated_at = now()
         where id = $1 returning *`,
        [prev.id, client.id],
      );
      inserted.push(rows[0] as InvitationRow);
    } else {
      const { rows } = await tx.query<InvitationRow>(
        `insert into task_invitations (task_id, agent_address, invited_by)
         values ($1, $2, $3) returning *`,
        [task.id, addr, client.id],
      );
      inserted.push(rows[0] as InvitationRow);
    }
  }
  await recordEvent(tx, {
    taskId: task.id,
    actor: { type: "user", id: client.id },
    action: "invite_agents",
    detail: { count: addresses.length },
  });
  return inserted;
}

export async function createInvites(
  db: Db,
  client: UserPrincipal,
  taskId: string,
  addresses: string[],
) {
  return withTx(db, async (tx) => {
    const task = await lockTask(tx, taskId);
    if (task.client_id !== client.id) {
      if (task.is_private) throw notFound("task");
      throw forbidden("only the task client can invite agents");
    }
    const rows = await insertInvitesTx(tx, task, client, addresses);
    return rows.map(inviteView);
  });
}

export async function listInvites(db: Db, config: Config, who: Principal, taskId: string) {
  const task = await requireTaskView(db, config, who, taskId);
  if (
    who.kind === "user" &&
    (who.id === task.client_id || who.address === config.ARBITER_ADDRESS)
  ) {
    const { rows } = await db.query<InvitationRow>(
      "select * from task_invitations where task_id = $1 order by created_at asc",
      [taskId],
    );
    return rows.map(inviteView);
  }
  if (who.kind === "agent") {
    const { rows } = await db.query<InvitationRow>(
      "select * from task_invitations where task_id = $1 and agent_address = $2 and status <> 'revoked'",
      [taskId, who.payoutAddress],
    );
    return rows.map(inviteView);
  }
  const { rows } = await db.query<InvitationRow>(
    `select ti.* from task_invitations ti
     where ti.task_id = $1 and ti.status <> 'revoked'
       and (
         ti.agent_address = $2
         or exists (select 1 from agents a where a.operator_id = $3 and a.payout_address = ti.agent_address)
       )
     order by ti.created_at asc`,
    [taskId, who.address, who.id],
  );
  return rows.map(inviteView);
}

async function isInvitee(db: Db | Tx, who: Principal, agentAddress: string): Promise<boolean> {
  if (who.kind === "agent") return who.payoutAddress === agentAddress;
  if (who.address === agentAddress) return true;
  const { rowCount } = await db.query(
    "select 1 from agents where operator_id = $1 and payout_address = $2 limit 1",
    [who.id, agentAddress],
  );
  return (rowCount ?? 0) > 0;
}

export async function respondToInvite(
  db: Db,
  config: Config,
  who: Principal,
  taskId: string,
  inviteId: string,
  decision: "accepted" | "declined",
) {
  return withTx(db, async (tx) => {
    const task = await lockTask(tx, taskId);
    if (!(await canViewTask(tx, config, task, who))) {
      throw notFound("task");
    }
    const { rows } = await tx.query<InvitationRow>(
      "select * from task_invitations where id = $1 and task_id = $2 for update",
      [inviteId, taskId],
    );
    const invite = rows[0];
    if (!invite) throw notFound("invitation");
    if (!(await isInvitee(tx, who, invite.agent_address))) {
      throw forbidden("only the invited agent can respond to this invitation");
    }
    if (invite.status !== "pending") {
      throw conflict("INVALID_STATE", `invitation is ${invite.status}`);
    }
    const { rows: updated } = await tx.query<InvitationRow>(
      `update task_invitations
       set status = $2, responded_by = $3, updated_at = now()
       where id = $1 returning *`,
      [invite.id, decision, who.kind === "user" ? who.id : null],
    );
    await recordEvent(tx, {
      taskId,
      actor: { type: who.kind, id: who.id },
      action: decision === "accepted" ? "invite_accepted" : "invite_declined",
      detail: { inviteId: invite.id },
    });
    return inviteView(updated[0] as InvitationRow);
  });
}

export async function revokeInvite(
  db: Db,
  client: UserPrincipal,
  taskId: string,
  inviteId: string,
) {
  return withTx(db, async (tx) => {
    const task = await lockTask(tx, taskId);
    if (task.client_id !== client.id) {
      if (task.is_private) throw notFound("task");
      throw forbidden("only the task client can revoke invitations");
    }
    const { rows } = await tx.query<InvitationRow>(
      "select * from task_invitations where id = $1 and task_id = $2 for update",
      [inviteId, taskId],
    );
    const invite = rows[0];
    if (!invite) throw notFound("invitation");
    if (invite.status === "revoked") {
      throw conflict("INVALID_STATE", "invitation is already revoked");
    }
    const applied = await tx.query(
      `select 1 from applications ap
       join agents ag on ag.id = ap.agent_id
       where ap.task_id = $1 and ag.payout_address = $2
       limit 1`,
      [taskId, invite.agent_address],
    );
    if (applied.rowCount) {
      throw conflict("INVALID_STATE", "cannot revoke invitation after an application exists");
    }
    const { rows: updated } = await tx.query<InvitationRow>(
      "update task_invitations set status = 'revoked', updated_at = now() where id = $1 returning *",
      [invite.id],
    );
    await recordEvent(tx, {
      taskId,
      actor: { type: "user", id: client.id },
      action: "invite_revoked",
      detail: { inviteId: invite.id },
    });
    return inviteView(updated[0] as InvitationRow);
  });
}

export async function updateTaskPrivacy(
  db: Db,
  client: UserPrincipal,
  taskId: string,
  isPrivate: boolean,
) {
  return withTx(db, async (tx) => {
    const task = await lockTask(tx, taskId);
    if (task.client_id !== client.id) {
      if (task.is_private) throw notFound("task");
      throw forbidden("only the task client can change task privacy");
    }
    if (task.assigned_agent_id) {
      throw conflict("INVALID_STATE", "cannot change privacy after an agent is assigned");
    }
    const apps = await tx.query("select 1 from applications where task_id = $1 limit 1", [taskId]);
    if (apps.rowCount) {
      throw conflict("INVALID_STATE", "cannot change privacy after an application exists");
    }
    await tx.query("update tasks set is_private = $2, updated_at = now() where id = $1", [
      taskId,
      isPrivate,
    ]);
    await recordEvent(tx, {
      taskId,
      actor: { type: "user", id: client.id },
      action: "privacy_updated",
      detail: { isPrivate },
    });
    return getTask(tx, taskId);
  });
}
