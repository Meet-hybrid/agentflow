/**
 * Automated accessibility tests using axe-core via vitest-axe.
 *
 * Every page component is rendered into jsdom and checked for WCAG 2.0-2.2
 * A/AA violations.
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
 *   - ErrorBox: role="alert", aria-live="assertive", moves focus on every new message
 *   - FieldError: inline error linked to the field; role="alert" announces it
 *   - Loading: role="status", aria-live="polite", aria-label
 *   - TxProgress: persistent role="status" and role="alert" live regions, aria-atomic
 *   - StatusBadge: aria-label with underscores replaced by spaces
 *   - ExplorerLink: descriptive aria-label with opens-in-new-tab hint
 *
 * Dialog.tsx
 *   - role="dialog" + aria-modal + labelled title
 *   - Focus trap for Tab/Shift+Tab, Escape closes, focus returns to opener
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
 *   - Status changes announced in a polite live region
 *   - Reason and ruling validation errors are announced and focus the field
 *   - Reload errors announced without stealing focus during polling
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
 * AgentProfile.tsx
 *   - Loaded profile page is checked with axe
 *
 * Arbiter.tsx
 *   - Disputes list has aria-label
 *   - <time> for dispute dates
 *   - Live region announces dispute count
 */

import { cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type React from "react";
import { useState } from "react";
import { MemoryRouter, Route, Routes } from "react-router";
import { afterEach, describe, expect, it, vi } from "vitest";
import { axe } from "vitest-axe";
import type { AppConfig, Task } from "../src/api.ts";
import { Dialog } from "../src/components/Dialog.tsx";
import { Layout, NotificationBell } from "../src/components/Layout.tsx";
import { TxProgress } from "../src/components/ui.tsx";
import { AgentProfile } from "../src/pages/AgentProfile.tsx";
import { Agents } from "../src/pages/Agents.tsx";
import { Arbiter } from "../src/pages/Arbiter.tsx";
import { CreateTask } from "../src/pages/CreateTask.tsx";
import { Dashboard } from "../src/pages/Dashboard.tsx";
import { Marketplace } from "../src/pages/Marketplace.tsx";
import { TaskDetail } from "../src/pages/TaskDetail.tsx";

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
    formatBytes: (bytes: number) =>
      bytes < 1024
        ? `${bytes} B`
        : bytes < 1024 * 1024
          ? `${(bytes / 1024).toFixed(1)} KiB`
          : `${(bytes / (1024 * 1024)).toFixed(1)} MiB`,
    validateArtifactFile: vi.fn(() => null),
    listArtifacts: vi.fn(async () => []),
    uploadArtifact: vi.fn(async () => ({})),
    downloadArtifact: vi.fn(async () => {}),
    openTaskStream: vi.fn(async () => () => {}),
    getTaskReview: vi.fn(async () => null),
    createTaskReview: vi.fn(async () => ({})),
    editTaskReview: vi.fn(async () => ({})),
    replyTaskReview: vi.fn(async () => ({})),
    listTaskMessages: vi.fn(async () => ({ items: [], nextCursor: null })),
    postTaskMessage: vi.fn(async () => ({})),
    getDisputeCase: vi.fn(async () => null),
    saveDisputeCase: vi.fn(async () => ({})),
    exportAccount: vi.fn(async () => ({})),
    requestAccountDeletion: vi.fn(async () => ({})),
    confirmAccountDeletion: vi.fn(async () => ({})),
    listTeams: vi.fn(async () => []),
    createTeam: vi.fn(async () => ({})),
    getTeam: vi.fn(async () => null),
    updateTeam: vi.fn(async () => ({})),
    deleteTeam: vi.fn(async () => ({ deleted: true })),
    addTeamMember: vi.fn(async () => ({})),
    acceptTeamMembership: vi.fn(async () => ({})),
    updateTeamMemberRole: vi.fn(async () => ({})),
    removeTeamMember: vi.fn(async () => ({ removed: true })),
    leaveTeam: vi.fn(async () => ({ removed: true })),
    transferTeamOwnership: vi.fn(async () => ({})),
    listTeamTasks: vi.fn(async () => []),
    listTeamAgents: vi.fn(async () => []),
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
  artifacts: {
    maxBytes: 10 * 1024 * 1024,
    maxPerTask: 20,
    contentTypes: ["application/pdf", "image/png", "text/plain"],
  },
  sponsorshipEnabled: false,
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
  category: "general",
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

// WCAG 2.0-2.2 A/AA rules only.
const AXE_OPTIONS = {
  runOnly: {
    type: "tag" as const,
    values: ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22a", "wcag22aa"],
  },
};

function DialogHarness() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" onClick={() => setOpen(true)}>
        Open dialog
      </button>
      <Dialog open={open} title="Confirm action" onClose={() => setOpen(false)}>
        <button type="button">First action</button>
        <button type="button">Second action</button>
      </Dialog>
    </>
  );
}

const sampleHistory = {
  task: sampleTask,
  role: "client" as const,
  events: [],
  chainOps: [],
  submissions: [],
  reviews: [],
  disputes: [],
  agentRuns: [],
};

afterEach(async () => {
  // cleanup() unmounts React trees and prevents setState-after-unmount errors
  // when useAsync resolves its promise after a test has ended.
  cleanup();
  window.localStorage.clear(); // the task form autosaves here
  vi.resetAllMocks();
  const { api } = await import("../src/api.ts");
  vi.mocked(api).mockResolvedValue([]);
  const { useSession } = await import("../src/session.tsx");
  vi.mocked(useSession).mockReturnValue(baseSession);
});

// ── Helper ───────────────────────────────────────────────────────────────────

async function renderAndAxe(ui: React.ReactElement) {
  const { container } = render(<MemoryRouter>{ui}</MemoryRouter>);
  return axe(container, AXE_OPTIONS);
}

// ── Tests ────────────────────────────────────────────────────────────────────

describe("a11y: Marketplace page", () => {
  it("has no WCAG violations", async () => {
    const results = await renderAndAxe(<Marketplace />);
    expect(results).toHaveNoViolations();
  });
});

describe("a11y: Agents page", () => {
  it("has no WCAG violations", async () => {
    const results = await renderAndAxe(<Agents />);
    expect(results).toHaveNoViolations();
  });
});

describe("a11y: Agent profile page", () => {
  it("has no violations when viewing a loaded profile", async () => {
    const { api } = await import("../src/api.ts");
    vi.mocked(api).mockResolvedValue({
      agent: {
        id: "a1",
        name: "Test agent",
        description: "An agent for accessibility checks.",
        status: "active",
        operator: `G${"A".repeat(55)}`,
      },
      stats: {
        tasksCompleted: 0,
        tasksRejected: 0,
        tasksDisputed: 0,
        disputesWon: 0,
        disputesLost: 0,
        earnings: [],
      },
      recentTasks: [],
      reputation: {
        ratingCount: 0,
        averageRating: 0,
        distribution: {},
        reviews: [],
        nextCursor: null,
      },
    } as never);
    const { container } = render(
      <MemoryRouter>
        <AgentProfile />
      </MemoryRouter>,
    );
    await screen.findByRole("heading", { name: "Test agent" });
    const results = await axe(container, AXE_OPTIONS);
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
    vi.mocked(api).mockImplementation(async (_method, path) => {
      if (String(path) === "/arbiter/disputes")
        return [
          {
            id: "d1",
            task_id: "t1",
            title: "Test task",
            reason: "Work not done",
            opened_by_type: "client",
            created_at: new Date().toISOString(),
          },
        ] as never;
      return [] as never;
    });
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

  it("moves focus to the first invalid field and announces its error on submit", async () => {
    const { useSession } = await import("../src/session.tsx");
    vi.mocked(useSession).mockReturnValue({
      ...baseSession,
      me: { user: { id: "u1", address: `G${"A".repeat(55)}`, isArbiter: false }, agents: [] },
    });
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <CreateTask />
      </MemoryRouter>,
    );
    const title = screen.getByLabelText("Title");
    await user.clear(title);
    await user.click(screen.getByRole("button", { name: "Continue" }));
    expect(title).toHaveFocus();
    expect(title).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("alert")).toHaveTextContent("at least 3 characters");
  });

  it("moves focus to each step's heading and has no violations on any step", async () => {
    const { useSession } = await import("../src/session.tsx");
    vi.mocked(useSession).mockReturnValue({
      ...baseSession,
      me: { user: { id: "u1", address: `G${"A".repeat(55)}`, isArbiter: false }, agents: [] },
    });
    const user = userEvent.setup();
    const { container } = render(
      <MemoryRouter>
        <CreateTask />
      </MemoryRouter>,
    );
    for (const step of [2, 3, 4]) {
      await user.click(screen.getByRole("button", { name: "Continue" }));
      const heading = screen.getByRole("heading", { name: new RegExp(`Step ${step} of 4`) });
      expect(heading).toHaveFocus();
      expect(await axe(container, AXE_OPTIONS)).toHaveNoViolations();
    }
    expect(screen.getByRole("button", { name: "Save and continue to funding" })).toBeEnabled();
  });
});

describe("a11y: TaskDetail page", () => {
  it("has no violations when not signed in", async () => {
    const { api } = await import("../src/api.ts");
    vi.mocked(api).mockImplementation(async (_method, path) => {
      if (String(path).endsWith("/history")) return sampleHistory as never;
      return [] as never;
    });
    const results = await renderAndAxe(<TaskDetail />);
    expect(results).toHaveNoViolations();
  });

  it("has no violations for a client viewing a submitted task", async () => {
    const { useSession } = await import("../src/session.tsx");
    vi.mocked(useSession).mockReturnValue({
      ...baseSession,
      me: { user: { id: "u1", address: `G${"A".repeat(55)}`, isArbiter: false }, agents: [] },
    });
    const { api } = await import("../src/api.ts");
    vi.mocked(api).mockImplementation(async (_method, path) => {
      if (String(path).endsWith("/history"))
        return { ...sampleHistory, task: { ...sampleTask, status: "submitted" } } as never;
      return [] as never;
    });
    const results = await renderAndAxe(<TaskDetail />);
    expect(results).toHaveNoViolations();
  });

  it("has no violations for the arbiter resolving a dispute", async () => {
    const { useSession } = await import("../src/session.tsx");
    vi.mocked(useSession).mockReturnValue({
      ...baseSession,
      me: { user: { id: "u1", address: `G${"A".repeat(55)}`, isArbiter: true }, agents: [] },
    });
    const { api } = await import("../src/api.ts");
    vi.mocked(api).mockImplementation(async (_method, path) => {
      if (String(path).endsWith("/history"))
        return {
          ...sampleHistory,
          role: "arbiter" as const,
          task: { ...sampleTask, status: "disputed" },
          disputes: [
            {
              id: "d1",
              opened_by_type: "client",
              reason: "Work not done",
              status: "open",
              payee_bps: null,
              resolution_reason: null,
            },
          ],
        } as never;
      return [] as never;
    });
    const results = await renderAndAxe(<TaskDetail />);
    expect(results).toHaveNoViolations();
  });
});

describe("a11y: Layout shell", () => {
  it("has no violations and exposes a keyboard skip link", async () => {
    const user = userEvent.setup();
    const { container } = render(
      <MemoryRouter>
        <Routes>
          <Route element={<Layout />}>
            <Route path="/" element={<Marketplace />} />
          </Route>
        </Routes>
      </MemoryRouter>,
    );
    const skipLink = screen.getByRole("link", { name: "Skip to main content" });
    const main = screen.getByRole("main");
    expect(skipLink).toHaveAttribute("href", "#main-content");
    expect(main).toHaveAttribute("tabindex", "-1");
    await user.tab();
    expect(skipLink).toHaveFocus();
    const results = await axe(container, AXE_OPTIONS);
    expect(results).toHaveNoViolations();
  });
});

describe("a11y: accessible behaviours", () => {
  it("announces and focuses the first error in the agent registration form", async () => {
    const { useSession } = await import("../src/session.tsx");
    vi.mocked(useSession).mockReturnValue({
      ...baseSession,
      me: { user: { id: "u1", address: `G${"A".repeat(55)}`, isArbiter: false }, agents: [] },
    });
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <Dashboard />
      </MemoryRouter>,
    );
    await screen.findByRole("button", { name: "Register agent" });
    await user.click(screen.getByRole("button", { name: "Register agent" }));
    expect(screen.getByLabelText("Name")).toHaveFocus();
    expect(screen.getByLabelText("Name")).toHaveAttribute("aria-invalid", "true");
    expect(
      screen.getAllByRole("alert").some((el) => /at least 3 characters/.test(el.textContent ?? "")),
    ).toBe(true);
  });

  it("focuses and announces the reason field when a dispute has no reason", async () => {
    const { useSession } = await import("../src/session.tsx");
    vi.mocked(useSession).mockReturnValue({
      ...baseSession,
      me: { user: { id: "u1", address: `G${"A".repeat(55)}`, isArbiter: false }, agents: [] },
    });
    const { api } = await import("../src/api.ts");
    vi.mocked(api).mockImplementation(async (_method, path) => {
      if (String(path).endsWith("/history"))
        return { ...sampleHistory, task: { ...sampleTask, status: "submitted" } } as never;
      return [] as never;
    });
    const user = userEvent.setup();
    render(
      <MemoryRouter>
        <TaskDetail />
      </MemoryRouter>,
    );
    const button = await screen.findByRole("button", { name: "Open dispute" });
    await user.click(button);
    expect(screen.getByLabelText(/Reason/)).toHaveFocus();
    expect(screen.getByLabelText(/Reason/)).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByText("Enter a reason before rejecting or disputing.")).toHaveAttribute(
      "role",
      "alert",
    );
  });

  it("announces transaction progress with live regions", async () => {
    const { rerender } = render(
      <TxProgress step="preparing" error={null} network={baseConfig.network} />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("Preparing the transaction");
    rerender(
      <TxProgress
        step="failed"
        error="Wallet rejected the transaction"
        network={baseConfig.network}
      />,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("Wallet rejected the transaction");
  });

  it("traps focus in a dialog and returns it on close", async () => {
    const user = userEvent.setup();
    render(<DialogHarness />);
    const opener = screen.getByRole("button", { name: "Open dialog" });
    await user.click(opener);
    expect(screen.getByRole("button", { name: "First action" })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: "Second action" })).toHaveFocus();
    await user.tab();
    expect(screen.getByRole("button", { name: "First action" })).toHaveFocus();
    await user.tab({ shift: true });
    expect(screen.getByRole("button", { name: "Second action" })).toHaveFocus();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(opener).toHaveFocus();
  });

  it("supports keyboard notification toggle and returns focus on Escape", async () => {
    const { api } = await import("../src/api.ts");
    vi.mocked(api).mockImplementation(async (_method, path) => {
      if (String(path) === "/notifications/unread-count") return { count: 0 } as never;
      if (String(path) === "/notifications?limit=20") return { items: [] } as never;
      return [] as never;
    });
    const user = userEvent.setup();
    const { container } = render(
      <MemoryRouter>
        <NotificationBell />
      </MemoryRouter>,
    );
    const trigger = screen.getByRole("button", { name: "0 unread notifications" });
    await user.click(trigger);
    expect(trigger).toHaveAttribute("aria-expanded", "true");
    const panel = screen.getByRole("region", { name: "Notifications" });
    expect(trigger).toHaveAttribute("aria-controls", panel.id);
    const results = await axe(container, AXE_OPTIONS);
    expect(results).toHaveNoViolations();
    await user.keyboard("{Escape}");
    await waitFor(() => expect(trigger).toHaveAttribute("aria-expanded", "false"));
    expect(trigger).toHaveFocus();
  });
});
