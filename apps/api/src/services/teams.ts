import type {
  AddTeamMemberRequest,
  CreateTeamRequest,
  TeamDetail,
  TeamMemberStatus,
  TeamMemberView,
  TeamRole,
  TeamSummary,
  TransferTeamOwnershipRequest,
  UpdateTeamMemberRoleRequest,
  UpdateTeamRequest,
} from "@agentflow/shared";
import type { UserPrincipal } from "../auth.ts";
import type { Config } from "../config.ts";
import { type Db, isUniqueViolation, type Tx, withTx } from "../db/pool.ts";
import { conflict, forbidden, notFound } from "../errors.ts";
import { TASK_SELECT, type TaskRow, taskView } from "./tasks.ts";

interface TeamRow {
  id: string;
  name: string;
  description: string;
  created_by: string;
  created_at: Date;
  updated_at: Date;
}

interface MemberRow {
  team_id: string;
  user_id: string;
  address: string;
  role: TeamRole;
  status: TeamMemberStatus;
  created_at: Date;
  accepted_at: Date | null;
}

async function getTeamRow(db: Db | Tx, teamId: string): Promise<TeamRow> {
  const { rows } = await db.query<TeamRow>("select * from teams where id = $1", [teamId]);
  if (!rows[0]) throw notFound("team");
  return rows[0];
}

export async function getActiveTeamRole(
  db: Db | Tx,
  teamId: string,
  userId: string,
): Promise<TeamRole | null> {
  const { rows } = await db.query<{ role: TeamRole }>(
    `select role from team_members
     where team_id = $1 and user_id = $2 and status = 'active'`,
    [teamId, userId],
  );
  return rows[0]?.role ?? null;
}

export async function requireActiveTeamRole(
  db: Db | Tx,
  teamId: string,
  userId: string,
  allowed?: TeamRole[],
): Promise<TeamRole> {
  await getTeamRow(db, teamId);
  const { rows } = await db.query<{ role: TeamRole; status: TeamMemberStatus }>(
    "select role, status from team_members where team_id = $1 and user_id = $2",
    [teamId, userId],
  );
  const row = rows[0];
  if (!row) throw forbidden("you are not a member of this team");
  if (row.status !== "active") throw forbidden("team membership must be accepted first");
  if (allowed && !allowed.includes(row.role)) {
    throw forbidden(`requires team role: ${allowed.join(" or ")}`);
  }
  return row.role;
}

async function countActiveOwners(db: Db | Tx, teamId: string): Promise<number> {
  const { rows } = await db.query<{ count: number }>(
    `select count(*)::int as count from team_members
     where team_id = $1 and role = 'owner' and status = 'active'`,
    [teamId],
  );
  return rows[0]?.count ?? 0;
}

async function fetchMembers(db: Db | Tx, teamId: string): Promise<TeamMemberView[]> {
  const { rows } = await db.query<MemberRow>(
    `select tm.team_id, tm.user_id, u.stellar_address as address, tm.role, tm.status,
            tm.created_at, tm.accepted_at
     from team_members tm
     join users u on u.id = tm.user_id
     where tm.team_id = $1
     order by
       case tm.role when 'owner' then 0 when 'admin' then 1 else 2 end,
       tm.created_at asc`,
    [teamId],
  );
  return rows.map((r) => ({
    userId: r.user_id,
    address: r.address,
    role: r.role,
    status: r.status,
    createdAt: r.created_at.toISOString(),
    acceptedAt: r.accepted_at?.toISOString() ?? null,
  }));
}

async function buildTeamDetail(db: Db | Tx, team: TeamRow, userId: string): Promise<TeamDetail> {
  const members = await fetchMembers(db, team.id);
  const me = members.find((m) => m.userId === userId);
  if (!me) throw forbidden("you are not a member of this team");
  return {
    id: team.id,
    name: team.name,
    description: team.description,
    myRole: me.role,
    myStatus: me.status,
    memberCount: members.filter((m) => m.status === "active").length,
    createdAt: team.created_at.toISOString(),
    updatedAt: team.updated_at.toISOString(),
    members,
  };
}

export async function createTeam(
  db: Db,
  who: UserPrincipal,
  req: CreateTeamRequest,
): Promise<TeamDetail> {
  return withTx(db, async (tx) => {
    const { rows } = await tx.query<TeamRow>(
      `insert into teams (name, description, created_by)
       values ($1, $2, $3) returning *`,
      [req.name, req.description, who.id],
    );
    const team = rows[0] as TeamRow;
    await tx.query(
      `insert into team_members (team_id, user_id, role, status, added_by, accepted_at)
       values ($1, $2, 'owner', 'active', $2, now())`,
      [team.id, who.id],
    );
    return buildTeamDetail(tx, team, who.id);
  });
}

export async function listMyTeams(db: Db, who: UserPrincipal): Promise<TeamSummary[]> {
  const { rows } = await db.query<{
    id: string;
    name: string;
    description: string;
    my_role: TeamRole;
    my_status: TeamMemberStatus;
    member_count: number;
    created_at: Date;
    updated_at: Date;
  }>(
    `select t.id, t.name, t.description, tm.role as my_role, tm.status as my_status,
            (select count(*)::int from team_members m
             where m.team_id = t.id and m.status = 'active') as member_count,
            t.created_at, t.updated_at
     from team_members tm
     join teams t on t.id = tm.team_id
     where tm.user_id = $1
     order by tm.status asc, t.created_at desc`,
    [who.id],
  );
  return rows.map((r) => ({
    id: r.id,
    name: r.name,
    description: r.description,
    myRole: r.my_role,
    myStatus: r.my_status,
    memberCount: r.member_count,
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
  }));
}

export async function getTeam(db: Db, who: UserPrincipal, teamId: string): Promise<TeamDetail> {
  await requireActiveTeamRole(db, teamId, who.id);
  const team = await getTeamRow(db, teamId);
  return buildTeamDetail(db, team, who.id);
}

export async function updateTeam(
  db: Db,
  who: UserPrincipal,
  teamId: string,
  req: UpdateTeamRequest,
): Promise<TeamDetail> {
  await requireActiveTeamRole(db, teamId, who.id, ["owner", "admin"]);
  const sets: string[] = [];
  const args: unknown[] = [];
  if (req.name !== undefined) {
    args.push(req.name);
    sets.push(`name = $${args.length}`);
  }
  if (req.description !== undefined) {
    args.push(req.description);
    sets.push(`description = $${args.length}`);
  }
  args.push(teamId);
  const { rows } = await db.query<TeamRow>(
    `update teams set ${sets.join(", ")}, updated_at = now() where id = $${args.length} returning *`,
    args,
  );
  if (!rows[0]) throw notFound("team");
  return buildTeamDetail(db, rows[0], who.id);
}

export async function deleteTeam(db: Db, who: UserPrincipal, teamId: string) {
  await requireActiveTeamRole(db, teamId, who.id, ["owner"]);
  const { rowCount } = await db.query("delete from teams where id = $1", [teamId]);
  if (!rowCount) throw notFound("team");
  return { deleted: true };
}

export async function listTeamMembers(
  db: Db,
  who: UserPrincipal,
  teamId: string,
): Promise<TeamMemberView[]> {
  await requireActiveTeamRole(db, teamId, who.id);
  return fetchMembers(db, teamId);
}

export async function addTeamMember(
  db: Db,
  who: UserPrincipal,
  teamId: string,
  req: AddTeamMemberRequest,
): Promise<TeamMemberView[]> {
  return withTx(db, async (tx) => {
    await requireActiveTeamRole(tx, teamId, who.id, ["owner"]);
    const { rows: users } = await tx.query<{ id: string }>(
      `insert into users (stellar_address) values ($1)
       on conflict (stellar_address) do update set stellar_address = excluded.stellar_address
       returning id`,
      [req.address],
    );
    const targetUserId = (users[0] as { id: string }).id;
    try {
      await tx.query(
        `insert into team_members (team_id, user_id, role, status, added_by)
         values ($1, $2, $3, 'pending', $4)`,
        [teamId, targetUserId, req.role, who.id],
      );
    } catch (e) {
      if (isUniqueViolation(e)) {
        throw conflict("ALREADY_MEMBER", "user is already a member of this team");
      }
      throw e;
    }
    return fetchMembers(tx, teamId);
  });
}

export async function acceptTeamMembership(
  db: Db,
  who: UserPrincipal,
  teamId: string,
): Promise<TeamDetail> {
  return withTx(db, async (tx) => {
    const team = await getTeamRow(tx, teamId);
    const { rows } = await tx.query<{ status: TeamMemberStatus }>(
      "select status from team_members where team_id = $1 and user_id = $2 for update",
      [teamId, who.id],
    );
    if (!rows[0]) throw notFound("team membership");
    if (rows[0].status !== "active") {
      await tx.query(
        `update team_members set status = 'active', accepted_at = now()
         where team_id = $1 and user_id = $2`,
        [teamId, who.id],
      );
    }
    return buildTeamDetail(tx, team, who.id);
  });
}

export async function updateTeamMemberRole(
  db: Db,
  who: UserPrincipal,
  teamId: string,
  targetUserId: string,
  req: UpdateTeamMemberRoleRequest,
): Promise<TeamMemberView[]> {
  return withTx(db, async (tx) => {
    await requireActiveTeamRole(tx, teamId, who.id, ["owner"]);
    const { rows } = await tx.query<{ role: TeamRole; status: TeamMemberStatus }>(
      "select role, status from team_members where team_id = $1 and user_id = $2 for update",
      [teamId, targetUserId],
    );
    const target = rows[0];
    if (!target) throw notFound("team member");
    if (target.role === "owner" && target.status === "active" && req.role !== "owner") {
      const owners = await countActiveOwners(tx, teamId);
      if (owners <= 1) throw conflict("LAST_OWNER", "cannot demote the last owner");
    }
    await tx.query("update team_members set role = $1 where team_id = $2 and user_id = $3", [
      req.role,
      teamId,
      targetUserId,
    ]);
    return fetchMembers(tx, teamId);
  });
}

export async function removeTeamMember(
  db: Db,
  who: UserPrincipal,
  teamId: string,
  targetUserId: string,
) {
  return withTx(db, async (tx) => {
    await getTeamRow(tx, teamId);
    const isSelf = targetUserId === who.id;
    if (!isSelf) {
      await requireActiveTeamRole(tx, teamId, who.id, ["owner"]);
    }
    const { rows } = await tx.query<{ role: TeamRole; status: TeamMemberStatus }>(
      "select role, status from team_members where team_id = $1 and user_id = $2 for update",
      [teamId, targetUserId],
    );
    const target = rows[0];
    if (!target) throw notFound("team member");
    if (target.role === "owner" && target.status === "active") {
      const owners = await countActiveOwners(tx, teamId);
      if (owners <= 1) {
        throw conflict(
          "LAST_OWNER",
          isSelf ? "the last owner cannot leave the team" : "cannot remove the last owner",
        );
      }
    }
    await tx.query("delete from team_members where team_id = $1 and user_id = $2", [
      teamId,
      targetUserId,
    ]);
    return { removed: true };
  });
}

export async function transferTeamOwnership(
  db: Db,
  who: UserPrincipal,
  teamId: string,
  req: TransferTeamOwnershipRequest,
): Promise<TeamDetail> {
  return withTx(db, async (tx) => {
    await requireActiveTeamRole(tx, teamId, who.id, ["owner"]);
    const team = await getTeamRow(tx, teamId);
    let targetUserId = req.userId;
    if (!targetUserId && req.address) {
      const { rows } = await tx.query<{ id: string }>(
        "select id from users where stellar_address = $1",
        [req.address],
      );
      targetUserId = rows[0]?.id;
    }
    if (!targetUserId) throw notFound("target user");
    const { rows: targetRows } = await tx.query<{ role: TeamRole; status: TeamMemberStatus }>(
      "select role, status from team_members where team_id = $1 and user_id = $2 for update",
      [teamId, targetUserId],
    );
    const target = targetRows[0];
    if (target?.status !== "active") {
      throw conflict("NOT_ACTIVE_MEMBER", "ownership can only be transferred to an active member");
    }
    if (targetUserId !== who.id) {
      await tx.query("update team_members set role = 'owner' where team_id = $1 and user_id = $2", [
        teamId,
        targetUserId,
      ]);
      await tx.query("update team_members set role = 'admin' where team_id = $1 and user_id = $2", [
        teamId,
        who.id,
      ]);
    }
    return buildTeamDetail(tx, team, who.id);
  });
}

export async function listTeamTasks(db: Db, config: Config, who: UserPrincipal, teamId: string) {
  await requireActiveTeamRole(db, teamId, who.id);
  const { rows } = await db.query<TaskRow>(
    `${TASK_SELECT} where t.team_id = $1 order by t.created_at desc limit 100`,
    [teamId],
  );
  return rows.map((r) => taskView(config, r, { includeSpec: false, viewer: who }));
}

export async function listTeamAgents(db: Db, who: UserPrincipal, teamId: string) {
  await requireActiveTeamRole(db, teamId, who.id);
  const { rows } = await db.query(
    `select a.id, a.name, a.description, a.payout_address, a.capabilities, a.status,
            a.team_id, a.created_at, u.stellar_address as operator
     from agents a
     join users u on u.id = a.operator_id
     where a.team_id = $1
     order by a.created_at desc`,
    [teamId],
  );
  return rows;
}
