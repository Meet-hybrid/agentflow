import type { TeamDetail, TeamSummary } from "@agentflow/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";
import { TeamMembersPanel, TeamSwitcher } from "../src/pages/Dashboard.tsx";

const activeTeam: TeamSummary = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Core Team",
  description: "Main org",
  myRole: "owner",
  myStatus: "active",
  memberCount: 2,
  createdAt: "2026-12-20T00:00:00.000Z",
  updatedAt: "2026-12-20T00:00:00.000Z",
};

const pendingTeam: TeamSummary = {
  id: "22222222-2222-4222-8222-222222222222",
  name: "Invited Team",
  description: "",
  myRole: "member",
  myStatus: "pending",
  memberCount: 1,
  createdAt: "2026-12-20T00:00:00.000Z",
  updatedAt: "2026-12-20T00:00:00.000Z",
};

const teamDetail: TeamDetail = {
  ...activeTeam,
  members: [
    {
      userId: "u-owner",
      address: "GOWNERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      role: "owner",
      status: "active",
      createdAt: "2026-12-20T00:00:00.000Z",
      acceptedAt: "2026-12-20T00:00:00.000Z",
    },
    {
      userId: "u-admin",
      address: "GADMINAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      role: "admin",
      status: "active",
      createdAt: "2026-12-20T00:00:00.000Z",
      acceptedAt: "2026-12-20T00:00:00.000Z",
    },
  ],
};

it("renders team switcher loading, empty, error, active and pending states", () => {
  const loading = renderToStaticMarkup(
    <MemoryRouter>
      <TeamSwitcher teams={[]} selectedTeamId={null} onSelect={vi.fn()} loading />
    </MemoryRouter>,
  );
  expect(loading).toContain("Loading teams");

  const empty = renderToStaticMarkup(
    <MemoryRouter>
      <TeamSwitcher teams={[]} selectedTeamId={null} onSelect={vi.fn()} />
    </MemoryRouter>,
  );
  expect(empty).toContain("You are not in any teams yet.");

  const err = renderToStaticMarkup(
    <MemoryRouter>
      <TeamSwitcher teams={[]} selectedTeamId={null} onSelect={vi.fn()} error="Network failure" />
    </MemoryRouter>,
  );
  expect(err).toContain('role="alert"');
  expect(err).toContain("Network failure");

  const populated = renderToStaticMarkup(
    <MemoryRouter>
      <TeamSwitcher
        teams={[activeTeam, pendingTeam]}
        selectedTeamId={activeTeam.id}
        onSelect={vi.fn()}
        onAccept={vi.fn()}
      />
    </MemoryRouter>,
  );
  expect(populated).toContain("Core Team (owner)");
  expect(populated).toContain("Invited Team");
  expect(populated).toContain("Accept");
});

it("renders member management for owners and hides owner actions for members", () => {
  const ownerHtml = renderToStaticMarkup(
    <MemoryRouter>
      <TeamMembersPanel
        team={teamDetail}
        currentUserId="u-owner"
        onAddMember={vi.fn()}
        onChangeRole={vi.fn()}
        onRemoveMember={vi.fn()}
        onLeaveTeam={vi.fn()}
        onTransferOwnership={vi.fn()}
        onDeleteTeam={vi.fn()}
      />
    </MemoryRouter>,
  );
  expect(ownerHtml).toContain("Core Team");
  expect(ownerHtml).toContain("Add team member");
  expect(ownerHtml).toContain("Make owner");
  expect(ownerHtml).toContain("Remove");
  expect(ownerHtml).toContain("Delete team");

  const memberHtml = renderToStaticMarkup(
    <MemoryRouter>
      <TeamMembersPanel
        team={{ ...teamDetail, myRole: "member" }}
        currentUserId="u-admin"
        onAddMember={vi.fn()}
        onLeaveTeam={vi.fn()}
        onDeleteTeam={vi.fn()}
      />
    </MemoryRouter>,
  );
  expect(memberHtml).not.toContain("Add team member");
  expect(memberHtml).not.toContain("Delete team");
  expect(memberHtml).toContain("Leave team");
});

it("renders loading, empty, error, and denied access states for team members panel", () => {
  expect(
    renderToStaticMarkup(<TeamMembersPanel team={null} currentUserId="u-1" loading />),
  ).toContain("Loading team details");

  expect(renderToStaticMarkup(<TeamMembersPanel team={null} currentUserId="u-1" />)).toContain(
    "Select a team",
  );

  expect(
    renderToStaticMarkup(<TeamMembersPanel team={null} currentUserId="u-1" error="Failed" />),
  ).toContain("Failed");

  const denied = renderToStaticMarkup(<TeamMembersPanel team={null} currentUserId="u-1" denied />);
  expect(denied).toContain('role="alert"');
  expect(denied).toContain("Access denied");
});
