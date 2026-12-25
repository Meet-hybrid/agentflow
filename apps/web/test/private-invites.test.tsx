import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { PrivacyInviteFields } from "../src/pages/CreateTask.tsx";
import { InvitationsPanel } from "../src/pages/TaskDetail.tsx";

describe("Private tasks and invitations UI", () => {
  it("renders private toggle and invite address input", () => {
    const html = renderToStaticMarkup(
      <PrivacyInviteFields
        isPrivate={true}
        setIsPrivate={vi.fn()}
        inviteInput="GABC"
        setInviteInput={vi.fn()}
      />,
    );
    expect(html).toContain("Private task");
    expect(html).toContain("Invite agent Stellar addresses");
    expect(html).toContain("GABC");
  });

  it("renders InvitationsPanel loading, privacy toggle and invite form for client", () => {
    const task = {
      id: "t1",
      onchainId: "a".repeat(64),
      title: "Private task",
      description: "desc",
      acceptanceCriteria: "crit",
      category: "general",
      taskType: "csv-aggregate",
      specSha256: "b".repeat(64),
      status: "open",
      reward: { asset: "XLM", assetContract: "C", amount: "10", baseUnits: "100000000" },
      deadline: new Date().toISOString(),
      constraints: { maxDurationSeconds: 60 },
      client: { id: "u1", address: "GCLIENT" },
      assignedAgent: null,
      rejections: 0,
      reviewWindowSeconds: null,
      submittedAt: null,
      isPrivate: true,
      escrow: { contractId: "C", network: "TESTNET" },
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <InvitationsPanel task={task} viewerRole="client" reloadTask={vi.fn()} />
      </MemoryRouter>,
    );
    expect(html).toContain("Invitations");
    expect(html).toContain("Make public");
    expect(html).toContain("Invite agent Stellar address");
    expect(html).toContain("Send invite");
  });
});
