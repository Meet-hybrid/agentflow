import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import type { History } from "../src/pages/TaskDetail.tsx";
import { Timeline } from "../src/pages/TaskDetail.tsx";

const baseTask = {
  id: "t1",
  onchainId: "a".repeat(64),
  title: "Test task",
  description: "desc",
  acceptanceCriteria: "crit",
  taskType: "js-function",
  specSha256: "b".repeat(64),
  status: "under_review",
  reward: { asset: "XLM", assetContract: "C", amount: "10", baseUnits: "100000000" },
  deadline: new Date().toISOString(),
  constraints: { maxDurationSeconds: 120 },
  client: { id: "u1", address: "GCLIENT" },
  assignedAgent: null,
  rejections: 1,
  reviewWindowSeconds: 3600,
  submittedAt: new Date().toISOString(),
  escrow: { contractId: "C", network: "Test SDF Network ; September 2015" },
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

function mkHistory(overrides: Partial<History> = {}): History {
  return {
    task: baseTask as History["task"],
    role: "client",
    events: [],
    chainOps: [],
    reviews: [],
    disputes: [],
    agentRuns: [],
    submissions: [],
    ...overrides,
  };
}

describe("Timeline", () => {
  it("handles loading state", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <Timeline loading />
      </MemoryRouter>,
    );
    expect(html).toContain("Loading");
  });

  it("handles error state", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <Timeline error="boom" />
      </MemoryRouter>,
    );
    expect(html).toContain("boom");
  });

  it("handles empty state", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <Timeline history={mkHistory()} network="Test SDF Network ; September 2015" />
      </MemoryRouter>,
    );
    expect(html).toContain("No events yet.");
  });

  it("lists events in order with time and actor", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <Timeline
          history={mkHistory({
            events: [
              {
                id: "e1",
                actor_type: "user",
                action: "create",
                from_status: null,
                to_status: "draft",
                created_at: "2026-01-01T00:00:00.000Z",
              },
              {
                id: "e2",
                actor_type: "chain",
                action: "fund_confirmed",
                from_status: "draft",
                to_status: "open",
                detail: { txHash: "t".repeat(64) },
                created_at: "2026-01-02T00:00:00.000Z",
              },
            ],
          })}
          network="Test SDF Network ; September 2015"
        />
      </MemoryRouter>,
    );
    expect(html.indexOf("create")).toBeLessThan(html.indexOf("fund confirmed"));
    expect(html).toContain("user");
    expect(html).toContain("chain");
    expect(html).toContain("t".repeat(8));
  });

  it("shows rejection reason", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <Timeline
          history={mkHistory({
            events: [
              {
                id: "e1",
                actor_type: "chain",
                action: "reject_confirmed",
                from_status: "submitted",
                to_status: "rejected",
                created_at: "2026-01-02T00:00:00.000Z",
              },
            ],
            reviews: [
              {
                id: "r1",
                decision: "rejected",
                reason: "wrong totals",
                created_at: "2026-01-02T00:00:00.000Z",
              },
            ],
          })}
          network="Test SDF Network ; September 2015"
        />
      </MemoryRouter>,
    );
    expect(html).toContain("wrong totals");
  });

  it("shows dispute split", () => {
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <Timeline
          history={mkHistory({
            events: [
              {
                id: "e1",
                actor_type: "chain",
                action: "resolve_confirmed",
                from_status: "disputed",
                to_status: "resolved",
                created_at: "2026-01-03T00:00:00.000Z",
              },
            ],
            disputes: [
              {
                id: "d1",
                opened_by_type: "client",
                reason: "bad",
                status: "resolved",
                payee_bps: 6000,
                resolution_reason: "split it",
              },
            ],
          })}
          network="Test SDF Network ; September 2015"
        />
      </MemoryRouter>,
    );
    expect(html).toContain("60%");
    expect(html).toContain("40%");
    expect(html).toContain("split it");
  });

  it("links on-chain events to explorer", () => {
    const tx = "x".repeat(64);
    const html = renderToStaticMarkup(
      <MemoryRouter>
        <Timeline
          history={mkHistory({
            events: [
              {
                id: "e1",
                actor_type: "chain",
                action: "approve_confirmed",
                from_status: "submitted",
                to_status: "approved",
                detail: { txHash: tx },
                created_at: "2026-01-02T00:00:00.000Z",
              },
            ],
          })}
          network="Test SDF Network ; September 2015"
        />
      </MemoryRouter>,
    );
    expect(html).toContain("stellar.expert");
    expect(html).toContain(tx.slice(0, 8));
  });
});
