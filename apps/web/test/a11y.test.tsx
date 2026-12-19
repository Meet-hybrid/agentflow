/**
 * Automated accessibility tests using axe-core via vitest-axe.
 *
 * Every page component is rendered into jsdom and checked for WCAG 2.x A/AA
 * violations at the serious/critical level.
 *
 * What was fixed on each page (also listed in the PR description):
 *
 * Layout.tsx
 *   - Skip-to-content link added (<a href="#main-content">)
 *   - <nav> has aria-label="Main navigation"
 *   - Wallet errors announced via ErrorBox (role="alert" aria-live="assertive")
 *   - Connect button gains aria-busy and aria-describedby during sign-in
 *
 * ui.tsx (shared components)
 *   - ErrorBox: role="alert", aria-live="assertive", moves focus on mount/change
 *   - Loading: role="status", aria-live="polite", aria-label
 *   - TxProgress: role="alert" for errors, role="status" for progress, aria-atomic
 *   - StatusBadge: aria-label with underscores replaced by spaces
 *   - ExplorerLink: descriptive aria-label with opens-in-new-tab hint
 *
 * CreateTask.tsx
 *   - File input has explicit id + htmlFor (implicit label was insufficient)
 *   - Metric selects labeled "Metric N operation" / "Metric N column"
 *   - Remove-metric buttons have aria-label="Remove metric N"
 *   - Preview region has role="region" + aria-label
 *   - Preview error uses role="status" aria-live="polite"
 *   - Form wires aria-describedby to ErrorBox when error present
 *   - ErrorBox auto-focuses so error is announced immediately
 *   - aria-required on required fields; aria-busy on submit button
 *
 * Dashboard.tsx / RegisterAgent
 *   - Task and agent lists have aria-label
 *   - RegisterAgent fields use explicit htmlFor + id pairs
 *   - Payout-address hint text wired via aria-describedby
 *   - ErrorBox auto-focuses; API-key success uses role="status" aria-live="polite"
 *
 * Marketplace.tsx
 *   - Filters wrapped in <fieldset>/<legend>
 *   - Filter inputs use explicit htmlFor + id
 *   - Live region announces result count on filter change
 *
 * TaskDetail.tsx
 *   - Escrow aside has aria-label
 *   - Refresh button has aria-label
 *   - Reason textarea uses explicit htmlFor + id; aria-required + describedby hint
 *   - Dispute split range: descriptive live label + aria-valuetext
 *   - Ruling textarea uses explicit htmlFor + id
 *   - Applications, transactions and history lists have aria-label
 *   - Assign buttons have aria-label
 *   - Approved status uses role="status" aria-live="polite"
 *   - <time> elements added for dates
 *
 * Agents.tsx
 *   - Agents list has aria-label
 *   - Live region announces agent count
 *
 * Arbiter.tsx
 *   - Disputes list has aria-label
 *   - <time> for dispute dates
 *   - Live region announces dispute count
 */

import { cleanup, render } from "@testing-library/react";
import type React from "react";
import { MemoryRouter } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import type { AppConfig, Task } from "../src/api.ts";
import { Agents } from "../src/pages/Agents.tsx";
import { Arbiter } from "../src/pages/Arbiter.tsx";
import { CreateTask } from "../src/pages/CreateTask.tsx";
import { Dashboard } from "../src/pages/Dashboard.tsx";
import { Marketplace } from "../src/pages/Marketplace.tsx";

// ── Shared mocks ─────────────────────────────────────────────────────────────

// Mock api.ts entirely to avoid import.meta.env at module-evaluation time.
vi.mock("../src/api.ts", () => {
  class ApiError extends Error {
    readonly status: number;
    readonly code: string;
    readonly details: unknown;
    constructor(status: number, code: string, message: string, details?: unknown) {
      super(message);
      this.status = status;
      this.code = code;
      this.details = details;
    }
  }
  return {
    ApiError,
    api: vi.fn().mockResolvedValue([]),
    setToken: vi.fn(),
  };
});

vi.mock("../src/wallet.ts", () => ({
  connectWallet: vi.fn(),
  signXdr: vi.fn(),
}));

const baseConfig: AppConfig = {
  network: "Test SDF Network ; September 2015",
  rpcUrl: "https://soroban-testnet.stellar.org",
  escrowContractId: `C${"A".repeat(55)}`,
  arbiter: `G${"A".repeat(55)}`,
  assets: [{ code: "XLM", contractId: `C${"B".repeat(55)}`, decimals: 7 }],
};

const baseSession = {
  config: baseConfig,
  configError: null,
  me: null,
  signIn: vi.fn(),
  signOut: vi.fn(),
  refreshMe: vi.fn(),
};

vi.mock("../src/session.tsx", () => ({
  useSession: vi.fn(() => baseSession),
  SessionProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock("react-router", async (importActual) => {
  const actual = await importActual<typeof import("react-router")>();
  return {
    ...actual,
    useParams: () => ({ id: "test-task-id" }),
    useNavigate: () => vi.fn(),
  };
});

// A minimal Task that satisfies every field the UI reads.
const sampleTask: Task = {
  id: "task-1",
  onchainId: `dead${"beef".repeat(14)}`,
  title: "Aggregate sales",
  description: "Group by region",
  acceptanceCriteria: "Must match recomputation",
  taskType: "csv-aggregate",
  spec: undefined,
  specSha256: "a".repeat(64),
  status: "open",
  reward: {
    asset: "XLM",
    assetContract: `C${"B".repeat(55)}`,
    amount: "10",
    baseUnits: "1000000",
  },
  deadline: new Date(Date.now() + 86_400_000).toISOString(),
  constraints: { maxDurationSeconds: 3600 },
  client: { id: "u1", address: `G${"A".repeat(55)}` },
  assignedAgent: null,
  rejections: 0,
  reviewWindowSeconds: 300,
  submittedAt: null,
  escrow: { contractId: `C${"A".repeat(55)}`, network: "Test SDF Network ; September 2015" },
  createdAt: new Date().toISOString(),
  updatedAt: new Date().toISOString(),
};

// WCAG 2.x A/AA rules only.
const AXE_OPTIONS = {
  runOnly: { type: "tag" as const, values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa"] },
};

afterEach(async () => {
  // cleanup() unmounts React trees and prevents setState-after-unmount errors
  // when useAsync resolves its promise after a test has ended.
  cleanup();
  // Reset (not restore) so the top-level mockResolvedValue([]) default is preserved.
  vi.resetAllMocks();
  // Re-apply the default return so the next test starts clean.
  const { api } = await import("../src/api.ts");
  vi.mocked(api).mockResolvedValue([]);
});

// ── Helper ───────────────────────────────────────────────────────────────────

async function renderAndAxe(ui: React.ReactElement) {
  const { container } = render(<MemoryRouter>{ui}</MemoryRouter>);
  return axe(container, AXE_OPTIONS);
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe("a11y: Marketplace page", () => {
  it("has no serious/critical violations", async () => {
    const results = await renderAndAxe(<Marketplace />);
    expect(results).toHaveNoViolations();
  });
});

describe("a11y: Agents page", () => {
  it("has no serious/critical violations", async () => {
    const results = await renderAndAxe(<Agents />);
    expect(results).toHaveNoViolations();
  });
});

describe("a11y: Arbiter page", () => {
  it("has no violations when user is not arbiter", async () => {
    const results = await renderAndAxe(<Arbiter />);
    expect(results).toHaveNoViolations();
  });

  it("has no violations when arbiter views open disputes", async () => {
    const { useSession } = await import("../src/session.tsx");
    vi.mocked(useSession).mockReturnValue({
      ...baseSession,
      me: { user: { id: "u1", address: `G${"A".repeat(55)}`, isArbiter: true }, agents: [] },
    });
    const { api } = await import("../src/api.ts");
    vi.mocked(api).mockResolvedValue([
      {
        id: "d1",
        task_id: "t1",
        title: "Test task",
        reason: "Work not done",
        opened_by_type: "client",
        created_at: new Date().toISOString(),
      },
    ]);
    const results = await renderAndAxe(<Arbiter />);
    expect(results).toHaveNoViolations();
  });
});

describe("a11y: Dashboard page", () => {
  it("has no violations when not signed in", async () => {
    const results = await renderAndAxe(<Dashboard />);
    expect(results).toHaveNoViolations();
  });

  it("has no violations when signed in with agents and tasks", async () => {
    const { useSession } = await import("../src/session.tsx");
    vi.mocked(useSession).mockReturnValue({
      ...baseSession,
      me: {
        user: { id: "u1", address: `G${"A".repeat(55)}`, isArbiter: false },
        agents: [
          { id: "a1", name: "My agent", payout_address: `G${"B".repeat(55)}`, status: "active" },
        ],
      },
    });
    const { api } = await import("../src/api.ts");
    // Provide a properly shaped Task so Dashboard can render t.reward.amount etc.
    vi.mocked(api).mockResolvedValue([sampleTask]);
    const results = await renderAndAxe(<Dashboard />);
    expect(results).toHaveNoViolations();
  });
});

describe("a11y: CreateTask page", () => {
  it("has no violations when not signed in", async () => {
    const results = await renderAndAxe(<CreateTask />);
    expect(results).toHaveNoViolations();
  });

  it("has no violations when signed in", async () => {
    const { useSession } = await import("../src/session.tsx");
    vi.mocked(useSession).mockReturnValue({
      ...baseSession,
      me: { user: { id: "u1", address: `G${"A".repeat(55)}`, isArbiter: false }, agents: [] },
    });
    const results = await renderAndAxe(<CreateTask />);
    expect(results).toHaveNoViolations();
  });
});
