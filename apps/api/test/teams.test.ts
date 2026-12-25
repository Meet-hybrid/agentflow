import { Keypair } from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call, type Harness, setup, signIn, taskBody } from "./helpers.ts";

let h: Harness;

beforeAll(async () => {
  h = await setup();
});
afterAll(() => h.close());

describe("teams, members, and roles (#136)", () => {
  it("enforces pending acceptance, role permissions, cross-team isolation, and immediate revocation", async () => {
    const owner = await signIn(h);
    const admin = await signIn(h);
    const member = await signIn(h);
    const outsider = await signIn(h);

    // Create two teams with unique IDs
    const t1 = await call(h, "POST", "/teams", owner, {
      name: "Alpha Team",
      description: "Primary team",
    });
    expect(t1.status).toBe(201);
    expect(t1.body.myRole).toBe("owner");
    expect(t1.body.myStatus).toBe("active");
    const team1Id = t1.body.id as string;

    const t2 = await call(h, "POST", "/teams", outsider, { name: "Beta Team" });
    expect(t2.status).toBe(201);
    const team2Id = t2.body.id as string;
    expect(team1Id).not.toBe(team2Id);

    // Owner adds admin and member as pending
    const addAdmin = await call(h, "POST", `/teams/${team1Id}/members`, owner, {
      address: admin.kp.publicKey(),
      role: "admin",
    });
    expect(addAdmin.status).toBe(201);

    const addMember = await call(h, "POST", `/teams/${team1Id}/members`, owner, {
      address: member.kp.publicKey(),
      role: "member",
    });
    expect(addMember.status).toBe(201);

    // Pending member has NO access until accepting
    expect((await call(h, "GET", `/teams/${team1Id}`, member)).status).toBe(403);
    expect((await call(h, "GET", `/teams/${team1Id}/tasks`, member)).status).toBe(403);
    expect((await call(h, "POST", "/tasks", member, taskBody({ teamId: team1Id }))).status).toBe(
      403,
    );

    // Admin and member accept
    const accAdmin = await call(h, "POST", `/teams/${team1Id}/accept`, admin, {});
    expect(accAdmin.status).toBe(200);
    expect(accAdmin.body.myStatus).toBe("active");
    expect(accAdmin.body.myRole).toBe("admin");

    const accMember = await call(h, "POST", `/teams/${team1Id}/accept`, member, {});
    expect(accMember.status).toBe(200);
    expect(accMember.body.myStatus).toBe("active");

    // Non-member & cross-team access denied
    expect((await call(h, "GET", `/teams/${team1Id}`, outsider)).status).toBe(403);
    expect((await call(h, "GET", `/teams/${team2Id}`, owner)).status).toBe(403);

    // Member can read team data & create tasks, but cannot register team agents or manage team
    expect((await call(h, "GET", `/teams/${team1Id}/members`, member)).status).toBe(200);
    const memberTask = await call(h, "POST", "/tasks", member, taskBody({ teamId: team1Id }));
    expect(memberTask.status).toBe(201);
    expect(memberTask.body.teamId).toBe(team1Id);
    const memberTaskId = memberTask.body.id as string;

    // Member cannot cancel draft or register team agent or update team or add members
    expect((await call(h, "POST", `/tasks/${memberTaskId}/cancel`, member, {})).status).toBe(403);
    expect(
      (
        await call(h, "POST", "/agents", member, {
          name: "member-agent",
          payoutAddress: Keypair.random().publicKey(),
          capabilities: [{ taskType: "csv-aggregate", maxRows: 100 }],
          teamId: team1Id,
        })
      ).status,
    ).toBe(403);
    expect((await call(h, "PATCH", `/teams/${team1Id}`, member, { name: "Renamed" })).status).toBe(
      403,
    );
    expect(
      (
        await call(h, "POST", `/teams/${team1Id}/members`, member, {
          address: Keypair.random().publicKey(),
          role: "member",
        })
      ).status,
    ).toBe(403);

    // Admin can register/edit/rotate team agent, update team, and cancel team draft task
    const adminAgent = await call(h, "POST", "/agents", admin, {
      name: `team-agent-${crypto.randomUUID().slice(0, 8)}`,
      payoutAddress: Keypair.random().publicKey(),
      capabilities: [{ taskType: "csv-aggregate", maxRows: 100 }],
      teamId: team1Id,
    });
    expect(adminAgent.status).toBe(201);
    const teamAgentId = adminAgent.body.agent.id as string;
    expect(adminAgent.body.agent.team_id).toBe(team1Id);

    // Owner can also edit & rotate the team agent, while member cannot
    expect(
      (await call(h, "PATCH", `/agents/${teamAgentId}`, owner, { description: "Updated" })).status,
    ).toBe(200);
    expect(
      (await call(h, "PATCH", `/agents/${teamAgentId}`, member, { description: "Nope" })).status,
    ).toBe(403);
    expect((await call(h, "POST", `/agents/${teamAgentId}/keys/rotate`, owner, {})).status).toBe(
      200,
    );

    // Admin cannot add/remove members or delete team
    expect(
      (
        await call(h, "POST", `/teams/${team1Id}/members`, admin, {
          address: Keypair.random().publicKey(),
          role: "member",
        })
      ).status,
    ).toBe(403);
    expect((await call(h, "DELETE", `/teams/${team1Id}`, admin)).status).toBe(403);

    // Team task & agent listing
    const teamTasks = await call(h, "GET", `/teams/${team1Id}/tasks`, member);
    expect(teamTasks.status).toBe(200);
    expect(teamTasks.body).toHaveLength(1);
    const teamAgents = await call(h, "GET", `/teams/${team1Id}/agents`, member);
    expect(teamAgents.status).toBe(200);
    expect(teamAgents.body).toHaveLength(1);

    // Chain-op permission check: team owner CANNOT prepare a chain-op for member's task
    const chainOpAttempt = await call(h, "POST", `/tasks/${memberTaskId}/chain-ops`, owner, {
      action: "fund",
    });
    expect(chainOpAttempt.status).toBe(403);

    // Admin cancels the draft task
    expect((await call(h, "POST", `/tasks/${memberTaskId}/cancel`, admin, {})).status).toBe(200);

    // Removing a member revokes access immediately
    const meMember = await call(h, "GET", "/me", member);
    const memberUserId = meMember.body.user.id as string;
    const removed = await call(h, "DELETE", `/teams/${team1Id}/members/${memberUserId}`, owner);
    expect(removed.status).toBe(200);
    expect((await call(h, "GET", `/teams/${team1Id}`, member)).status).toBe(403);
    expect((await call(h, "GET", `/teams/${team1Id}/tasks`, member)).status).toBe(403);
  });

  it("enforces last-owner rules, ownership transfer, self-leave, team deletion, and non-team rows", async () => {
    const owner = await signIn(h);
    const successor = await signIn(h);
    const pendingUser = await signIn(h);

    const t = await call(h, "POST", "/teams", owner, { name: "Gamma Team" });
    expect(t.status).toBe(201);
    const teamId = t.body.id as string;

    const ownerUserId = (await call(h, "GET", "/me", owner)).body.user.id as string;
    const succUserId = (await call(h, "GET", "/me", successor)).body.user.id as string;

    // Last owner cannot leave or demote self
    const leaveAlone = await call(h, "DELETE", `/teams/${teamId}/members/me`, owner);
    expect(leaveAlone.status).toBe(409);
    expect(leaveAlone.body.error.code).toBe("LAST_OWNER");

    const demoteSelf = await call(h, "PATCH", `/teams/${teamId}/members/${ownerUserId}`, owner, {
      role: "admin",
    });
    expect(demoteSelf.status).toBe(409);
    expect(demoteSelf.body.error.code).toBe("LAST_OWNER");

    // Add pendingUser (not accepted) and successor (accepted)
    await call(h, "POST", `/teams/${teamId}/members`, owner, {
      address: pendingUser.kp.publicKey(),
      role: "member",
    });
    await call(h, "POST", `/teams/${teamId}/members`, owner, {
      address: successor.kp.publicKey(),
      role: "admin",
    });
    await call(h, "POST", `/teams/${teamId}/accept`, successor, {});

    // Cannot transfer ownership to pending member
    const badTransfer = await call(h, "POST", `/teams/${teamId}/transfer`, owner, {
      address: pendingUser.kp.publicKey(),
    });
    expect(badTransfer.status).toBe(409);
    expect(badTransfer.body.error.code).toBe("NOT_ACTIVE_MEMBER");

    // Transfer ownership to successor
    const transfer = await call(h, "POST", `/teams/${teamId}/transfer`, owner, {
      userId: succUserId,
    });
    expect(transfer.status).toBe(200);
    expect(transfer.body.myRole).toBe("admin");

    // Previous owner (now admin) can leave
    const left = await call(h, "DELETE", `/teams/${teamId}/members/me`, owner);
    expect(left.status).toBe(200);
    expect((await call(h, "GET", `/teams/${teamId}`, owner)).status).toBe(403);

    // Non-team task keeps existing single-wallet rules
    const soloTask = await call(h, "POST", "/tasks", owner, taskBody());
    expect(soloTask.status).toBe(201);
    expect(soloTask.body.teamId).toBeNull();
    expect((await call(h, "GET", `/tasks/${soloTask.body.id}`, successor)).status).toBe(404);

    // New owner deletes team
    const del = await call(h, "DELETE", `/teams/${teamId}`, successor);
    expect(del.status).toBe(200);
    expect((await call(h, "GET", `/teams/${teamId}`, successor)).status).toBe(404);
  });
});
