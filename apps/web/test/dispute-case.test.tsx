import type { DisputeCaseView } from "@agentflow/shared";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { expect, it } from "vitest";
import { type ArbiterDispute, ArbiterDisputeCard } from "../src/pages/Arbiter.tsx";
import { DisputeCasePanel } from "../src/pages/TaskDetail.tsx";

function baseCase(overrides: Partial<DisputeCaseView> = {}): DisputeCaseView {
  return {
    task: {
      id: "task-1",
      title: "Verify CSV output",
      status: "disputed",
      taskType: "csv-aggregate",
      reward: { asset: "XLM", amount: "10" },
      deadline: "2026-12-31T00:00:00.000Z",
      onchainId: "onchain-1",
      client: { id: "c1", address: "GCLIENT..." },
      assignedAgent: { id: "a1", name: "Runner", payoutAddress: "GPAYEE..." },
    },
    disputedAt: "2026-12-20T09:00:00.000Z",
    resolvedAt: null,
    disputeStatus: "open",
    disputeReason: "Totals mismatch",
    onchainEvidenceDigest: "ab".repeat(32),
    client: { statement: null, links: [], updatedAt: null },
    payee: { statement: null, links: [], updatedAt: null },
    myParty: "client",
    canEdit: true,
    locked: false,
    ...overrides,
  };
}

it("renders submission form for a party without an existing statement", () => {
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <DisputeCasePanel data={baseCase()} />
    </MemoryRouter>,
  );
  expect(html).toContain("Submit your evidence");
  expect(html).toContain("Submit evidence");
  expect(html).toContain("Add link");
});

it("renders edit state, saved notice, and error alert when editing", () => {
  const data = baseCase({
    client: {
      statement: "My <script>alert(1)</script> statement",
      links: [{ url: "https://example.com/log", label: "Execution log", sha256: "cd".repeat(32) }],
      updatedAt: "2026-12-20T09:30:00.000Z",
    },
  });
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <DisputeCasePanel data={data} saved error="Statement too long" />
    </MemoryRouter>,
  );
  expect(html).toContain("Edit your evidence");
  expect(html).toContain("Update evidence");
  expect(html).toContain("Evidence saved.");
  expect(html).toContain('role="alert"');
  expect(html).toContain("Statement too long");
  expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
  expect(html).not.toContain("<script>alert(1)</script>");
});

it("renders read-only locked case view after resolution", () => {
  const data = baseCase({
    disputeStatus: "resolved",
    resolvedAt: "2026-12-20T10:00:00.000Z",
    locked: true,
    canEdit: false,
    client: { statement: "Client case", links: [], updatedAt: "2026-12-20T09:10:00.000Z" },
    payee: { statement: "Payee case", links: [], updatedAt: "2026-12-20T09:20:00.000Z" },
  });
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <DisputeCasePanel data={data} />
    </MemoryRouter>,
  );
  expect(html).toContain("Dispute resolved — evidence is read-only and locked.");
  expect(html).toContain("Client case");
  expect(html).toContain("Payee case");
  expect(html).not.toContain("Submit evidence");
  expect(html).not.toContain("Update evidence");
});

it("renders arbiter dispute card with both sides and safe links", () => {
  const dispute: ArbiterDispute = {
    id: "d1",
    task_id: "task-1",
    title: "Verify CSV output",
    reason: "Totals mismatch",
    opened_by_type: "client",
    created_at: "2026-12-20T09:00:00.000Z",
    asset_code: "XLM",
    formatted_amount: "10",
    onchain_evidence_digest: "ef".repeat(32),
    case: {
      client: {
        statement: "Client <img src=x onerror=alert(1)> proof",
        links: [
          { url: "https://example.com/client.json", label: "Client JSON", sha256: "12".repeat(32) },
          { url: "http://localhost/bad", label: "Unsafe link" },
        ],
        updatedAt: "2026-12-20T09:15:00.000Z",
      },
      payee: {
        statement: "Payee proof",
        links: [],
        updatedAt: "2026-12-20T09:20:00.000Z",
      },
    },
  };
  const html = renderToStaticMarkup(
    <MemoryRouter>
      <ul>
        <ArbiterDisputeCard dispute={dispute} />
      </ul>
    </MemoryRouter>,
  );
  expect(html).toContain("Verify CSV output");
  expect(html).toContain("https://example.com/client.json");
  expect(html).not.toContain('href="http://localhost/bad"');
  expect(html).not.toContain("<img src=x");
  expect(html).toContain("&lt;img src=x");
  expect(html).toContain("Payee proof");
});
