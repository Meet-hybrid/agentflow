import { randomBytes } from "node:crypto";
import {
  type AccountDeletionBlocker,
  type AccountDeletionConfirmResult,
  type AccountDeletionRequestResult,
  type AccountExport,
  DELETED_ACCOUNT_MARKER,
} from "@agentflow/shared";
import { sha256, type UserPrincipal } from "../auth.ts";
import type { Config } from "../config.ts";
import { type Db, type Tx, withTx } from "../db/pool.ts";
import { badRequest, conflict, forbidden, notFound } from "../errors.ts";

const DELETION_CODE_TTL_MS = 15 * 60 * 1000;
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

function generateShortCode(length = 8): string {
  const bytes = randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += CODE_ALPHABET[(bytes[i] as number) % CODE_ALPHABET.length];
  }
  return out;
}

function assertSelfServiceAllowed(config: Config, user: UserPrincipal) {
  if (user.address === config.ARBITER_ADDRESS) {
    throw forbidden("platform arbiter/admin accounts cannot be deleted through self-service");
  }
}

export async function exportAccountData(db: Db, user: UserPrincipal): Promise<AccountExport> {
  const { rows: userRows } = await db.query<{
    id: string;
    stellar_address: string;
    created_at: Date;
    deleted_at: Date | null;
  }>("select id, stellar_address, created_at, deleted_at from users where id = $1", [user.id]);
  const profile = userRows[0];
  if (!profile || profile.deleted_at) throw notFound("user");

  const { rows: agentRows } = await db.query<{
    id: string;
    name: string;
    description: string;
    payout_address: string;
    capabilities: unknown;
    status: string;
    created_at: Date;
    updated_at: Date;
  }>(
    `select id, name, description, payout_address, capabilities, status, created_at, updated_at
     from agents where operator_id = $1 order by created_at asc`,
    [user.id],
  );

  // Key metadata only; never select or return key_hash or signing secrets.
  const { rows: keyRows } = await db.query<{
    id: string;
    agent_id: string;
    label: string | null;
    prefix: string;
    scopes: string[];
    created_at: Date;
    last_used_at: Date | null;
    revoked_at: Date | null;
  }>(
    `select k.id, k.agent_id, k.label, k.prefix, k.scopes, k.created_at, k.last_used_at, k.revoked_at
     from agent_keys k
     join agents a on a.id = k.agent_id
     where a.operator_id = $1
     order by k.created_at asc`,
    [user.id],
  );
  const keysByAgent = new Map<string, AccountExport["agents"][number]["keys"]>();
  for (const k of keyRows) {
    const list = keysByAgent.get(k.agent_id) ?? [];
    list.push({
      id: k.id,
      label: k.label,
      prefix: k.prefix,
      scopes: k.scopes,
      createdAt: k.created_at.toISOString(),
      lastUsedAt: k.last_used_at ? k.last_used_at.toISOString() : null,
      revokedAt: k.revoked_at ? k.revoked_at.toISOString() : null,
    });
    keysByAgent.set(k.agent_id, list);
  }

  const { rows: taskRows } = await db.query<{
    id: string;
    onchain_id: string;
    title: string;
    description: string;
    acceptance_criteria: string;
    task_type: string;
    asset_code: string;
    amount: string;
    status: string;
    deadline: Date;
    created_at: Date;
    updated_at: Date;
  }>(
    `select id, onchain_id, title, description, acceptance_criteria, task_type, asset_code,
            amount::text as amount, status, deadline, created_at, updated_at
     from tasks where client_id = $1 order by created_at asc`,
    [user.id],
  );

  const { rows: appRows } = await db.query<{
    id: string;
    task_id: string;
    agent_id: string;
    message: string;
    status: string;
    created_at: Date;
  }>(
    `select ap.id, ap.task_id, ap.agent_id, ap.message, ap.status, ap.created_at
     from applications ap
     join agents a on a.id = ap.agent_id
     where a.operator_id = $1
     order by ap.created_at asc`,
    [user.id],
  );

  const { rows: subRows } = await db.query<{
    id: string;
    task_id: string;
    agent_id: string;
    attempt: number;
    digest: string;
    status: string;
    created_at: Date;
  }>(
    `select s.id, s.task_id, s.agent_id, s.attempt, s.digest, s.status, s.created_at
     from submissions s
     join agents a on a.id = s.agent_id
     where a.operator_id = $1
     order by s.created_at asc`,
    [user.id],
  );

  const { rows: tplRows } = await db.query<{
    id: string;
    title: string;
    description: string;
    acceptance_criteria: string;
    task_type: string;
    reward_asset: string;
    reward_amount: string;
    deadline_length_seconds: number;
    created_at: Date;
    updated_at: Date;
  }>(
    `select id, title, description, acceptance_criteria, task_type, reward_asset,
            reward_amount::text as reward_amount, deadline_length_seconds, created_at, updated_at
     from task_templates where owner_id = $1 order by created_at asc`,
    [user.id],
  );

  const { rows: reviewRows } = await db.query<{
    id: string;
    task_id: string;
    rating: number;
    feedback: string;
    reply: string | null;
    reviewer_id: string;
    agent_id: string;
    created_at: Date;
  }>(
    `select distinct r.id, r.task_id, r.rating, r.feedback, r.reply, r.reviewer_id, r.agent_id, r.created_at
     from agent_reviews r
     left join agents a on a.id = r.agent_id
     where r.reviewer_id = $1 or a.operator_id = $1
     order by r.created_at asc`,
    [user.id],
  );

  const { rows: notifRows } = await db.query<{
    id: string;
    type: string;
    title: string;
    body: string;
    read_at: Date | null;
    created_at: Date;
  }>(
    `select id::text as id, type, title, body, read_at, created_at
     from notifications where recipient_id = $1 order by created_at asc`,
    [user.id],
  );

  return {
    exportedAt: new Date().toISOString(),
    profile: {
      id: profile.id,
      stellarAddress: profile.stellar_address,
      createdAt: profile.created_at.toISOString(),
      deletedAt: null,
    },
    agents: agentRows.map((a) => ({
      id: a.id,
      name: a.name,
      description: a.description,
      payoutAddress: a.payout_address,
      capabilities: a.capabilities,
      status: a.status,
      createdAt: a.created_at.toISOString(),
      updatedAt: a.updated_at.toISOString(),
      keys: keysByAgent.get(a.id) ?? [],
    })),
    tasks: taskRows.map((t) => ({
      id: t.id,
      onchainId: t.onchain_id,
      title: t.title,
      description: t.description,
      acceptanceCriteria: t.acceptance_criteria,
      taskType: t.task_type,
      assetCode: t.asset_code,
      amount: t.amount,
      status: t.status,
      deadline: t.deadline.toISOString(),
      createdAt: t.created_at.toISOString(),
      updatedAt: t.updated_at.toISOString(),
    })),
    applications: appRows.map((ap) => ({
      id: ap.id,
      taskId: ap.task_id,
      agentId: ap.agent_id,
      message: ap.message,
      status: ap.status,
      createdAt: ap.created_at.toISOString(),
    })),
    submissions: subRows.map((s) => ({
      id: s.id,
      taskId: s.task_id,
      agentId: s.agent_id,
      attempt: s.attempt,
      digest: s.digest,
      status: s.status,
      createdAt: s.created_at.toISOString(),
    })),
    templates: tplRows.map((tp) => ({
      id: tp.id,
      title: tp.title,
      description: tp.description,
      acceptanceCriteria: tp.acceptance_criteria,
      taskType: tp.task_type,
      rewardAsset: tp.reward_asset,
      rewardAmount: tp.reward_amount,
      deadlineLengthSeconds: tp.deadline_length_seconds,
      createdAt: tp.created_at.toISOString(),
      updatedAt: tp.updated_at.toISOString(),
    })),
    reviews: reviewRows.map((r) => ({
      id: r.id,
      taskId: r.task_id,
      rating: r.rating,
      comment: r.feedback,
      reply: r.reply,
      reviewerId: r.reviewer_id,
      agentId: r.agent_id,
      createdAt: r.created_at.toISOString(),
    })),
    notifications: notifRows.map((n) => ({
      id: n.id,
      type: n.type,
      title: n.title,
      body: n.body,
      readAt: n.read_at ? n.read_at.toISOString() : null,
      createdAt: n.created_at.toISOString(),
    })),
  };
}

export async function findDeletionBlockers(
  db: Db | Tx,
  userId: string,
): Promise<AccountDeletionBlocker[]> {
  const blockers: AccountDeletionBlocker[] = [];

  const { rows: activeAgents } = await db.query<{ id: string; name: string }>(
    "select id, name from agents where operator_id = $1 and status = 'active' order by created_at asc",
    [userId],
  );
  for (const a of activeAgents) {
    blockers.push({
      type: "active_agent",
      resourceId: a.id,
      reason: `Agent "${a.name}" is still active; suspend it before deleting your account`,
    });
  }

  const { rows: taskRows } = await db.query<{
    id: string;
    title: string;
    status: string;
  }>(
    `select distinct t.id, t.title, t.status
     from tasks t
     left join agents a on a.id = t.assigned_agent_id
     where (t.client_id = $1 or a.operator_id = $1)
       and t.status not in ('paid', 'resolved', 'cancelled', 'refunded')
     order by t.id asc`,
    [userId],
  );
  for (const t of taskRows) {
    if (t.status === "approved") {
      blockers.push({
        type: "unpaid_reward",
        resourceId: t.id,
        reason: `Task "${t.title}" has an approved but unpaid reward`,
      });
    } else {
      blockers.push({
        type: "open_task",
        resourceId: t.id,
        reason: `Task "${t.title}" is still open (status: ${t.status})`,
      });
    }
  }

  const { rows: chainOpRows } = await db.query<{ id: string; action: string; status: string }>(
    `select distinct c.id, c.action, c.status
     from chain_ops c
     join tasks t on t.id = c.task_id
     left join agents a on a.id = t.assigned_agent_id
     where c.status in ('prepared', 'submitted')
       and (
         t.client_id = $1
         or a.operator_id = $1
         or (c.requested_by_type = 'user' and c.requested_by_id = $1)
       )
     order by c.id asc`,
    [userId],
  );
  for (const op of chainOpRows) {
    blockers.push({
      type: "pending_chain_op",
      resourceId: op.id,
      reason: `Pending on-chain operation (${op.action}, ${op.status}) must settle first`,
    });
  }

  const { rows: disputeRows } = await db.query<{ id: string; task_id: string }>(
    `select distinct d.id, d.task_id
     from disputes d
     join tasks t on t.id = d.task_id
     left join agents a on a.id = t.assigned_agent_id
     where d.status = 'open' and (t.client_id = $1 or a.operator_id = $1)
     order by d.id asc`,
    [userId],
  );
  for (const d of disputeRows) {
    blockers.push({
      type: "open_dispute",
      resourceId: d.id,
      reason: `Open dispute on task ${d.task_id} must be resolved first`,
    });
  }

  return blockers;
}

export async function requestAccountDeletion(
  db: Db,
  config: Config,
  user: UserPrincipal,
): Promise<AccountDeletionRequestResult> {
  assertSelfServiceAllowed(config, user);
  const blockers = await findDeletionBlockers(db, user.id);
  if (blockers.length > 0) {
    throw conflict("DELETION_BLOCKED", "account has unresolved blockers preventing deletion", {
      blockers,
    });
  }

  const code = generateShortCode(8);
  const expiresAt = new Date(Date.now() + DELETION_CODE_TTL_MS);

  await withTx(db, async (tx) => {
    // Cancel any existing pending request before issuing a new one.
    await tx.query(
      `update account_deletion_requests
       set cancelled_at = now()
       where user_id = $1 and used_at is null and cancelled_at is null`,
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

export async function confirmAccountDeletion(
  db: Db,
  config: Config,
  user: UserPrincipal,
  rawCode: string,
): Promise<AccountDeletionConfirmResult> {
  assertSelfServiceAllowed(config, user);
  const normalized = rawCode.trim().toUpperCase();
  if (!normalized) throw badRequest("deletion code is required");

  await withTx(db, async (tx) => {
    const { rows: reqRows } = await tx.query<{ id: string }>(
      `select id from account_deletion_requests
       where user_id = $1
         and code_hash = $2
         and used_at is null
         and cancelled_at is null
         and expires_at > now()
       order by created_at desc
       limit 1
       for update`,
      [user.id, sha256(normalized)],
    );
    const reqRow = reqRows[0];
    if (!reqRow) {
      throw badRequest("invalid, expired, or already used deletion code");
    }

    const blockers = await findDeletionBlockers(tx, user.id);
    if (blockers.length > 0) {
      throw conflict("DELETION_BLOCKED", "account has unresolved blockers preventing deletion", {
        blockers,
      });
    }

    await tx.query("update account_deletion_requests set used_at = now() where id = $1", [
      reqRow.id,
    ]);
    await tx.query("delete from sessions where user_id = $1", [user.id]);
    await tx.query(
      `update agent_keys set revoked_at = now()
       where agent_id in (select id from agents where operator_id = $1)
         and revoked_at is null`,
      [user.id],
    );
    await tx.query("delete from notifications where recipient_id = $1", [user.id]);
    await tx.query("delete from notification_preferences where user_id = $1", [user.id]);
    await tx.query("delete from email_deliveries where user_id = $1", [user.id]);
    await tx.query("delete from notification_emails where user_id = $1", [user.id]);
    await tx.query("delete from task_templates where owner_id = $1", [user.id]);
    // Webhooks hold a signing secret and keep sending; caps are personal settings.
    await tx.query("delete from task_webhooks where created_by = $1", [user.id]);
    await tx.query("delete from spending_caps where client_id = $1", [user.id]);

    // Remove unused agent identities; anonymize any retained for historical tasks/submissions.
    await tx.query(
      `delete from agents a
       where a.operator_id = $1
         and not exists (select 1 from tasks t where t.assigned_agent_id = a.id)
         and not exists (select 1 from submissions s where s.agent_id = a.id)
         and not exists (select 1 from applications ap where ap.agent_id = a.id)
         and not exists (select 1 from agent_reviews r where r.agent_id = a.id)`,
      [user.id],
    );
    await tx.query(
      `update agents
       set name = 'Deleted Agent',
           description = '',
           payout_address = $2,
           status = 'suspended',
           updated_at = now()
       where operator_id = $1`,
      [user.id, DELETED_ACCOUNT_MARKER],
    );

    await tx.query(
      `update users
       set stellar_address = $2,
           deleted_at = now()
       where id = $1`,
      [user.id, `${DELETED_ACCOUNT_MARKER}:${user.id}`],
    );
  });

  return { deleted: true, anonymizedRecords: true };
}
