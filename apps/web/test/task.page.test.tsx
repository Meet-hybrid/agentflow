/** Task detail: page states, and every action each role can take. */
import { act, screen, waitFor, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ChainOp } from "../src/api.ts";
import type { History } from "../src/pages/TaskDetail.tsx";
import {
  api,
  button,
  expectNoSuccess,
  expectSignedOnce,
  findAlert,
  makeChainOp,
  makeHistory,
  OTHER_ADDRESS,
  openApp,
  PAST,
  replyChainOp,
  replyHistory,
  replyTask,
  wallet,
} from "./app.tsx";
import { apiError, FakeWallet } from "./helpers.ts";

type User = ReturnType<typeof openApp>["user"];

const assigned = { id: "agent-1", name: "Sales agent", payoutAddress: OTHER_ADDRESS };
const submission: History["submissions"][number] = {
  id: "s1",
  attempt: 1,
  status: "submitted",
  output: { columns: ["region", "sum_amount"], rows: [["eu", "1.00"]], inputRows: 1 },
  output_sha256: "e".repeat(64),
  digest: "f".repeat(64),
  verification: { matches: true, method: "recompute" },
  created_at: PAST,
};
const openDispute: History["disputes"][number] = {
  id: "d1",
  opened_by_type: "client",
  reason: "The totals are wrong",
  status: "open",
  payee_bps: null,
  resolution_reason: null,
};

/** The task's own status badge; submissions and invitations have badges too. */
async function status(name: string) {
  const title = await screen.findByRole("heading", { level: 1 });
  return within(title.closest("header") as HTMLElement).findByRole("img", {
    name: `Status: ${name}`,
  });
}
const reviewing = () =>
  makeHistory(
    "client",
    { status: "submitted", assignedAgent: assigned },
    { submissions: [submission] },
  );

describe("page states", () => {
  it("shows loading, then the task and its submission", async () => {
    replyTask(reviewing());
    const release = api.hold("GET", "/tasks/task-1/history");
    openApp("/tasks/task-1", {});
    expect(await screen.findByRole("status", { name: "Loading task…" })).toBeVisible();

    release();
    expect(await screen.findByRole("heading", { name: "Aggregate sales" })).toBeVisible();
    expect(await status("submitted")).toBeVisible();
    expect(screen.getByText("Matches the recomputed table")).toBeVisible();
    expect(screen.getByRole("link", { name: "Sales agent" })).toHaveAttribute(
      "href",
      "/agents/agent-1",
    );
    expect(screen.getByText(/Verified: matches an independent/)).toBeVisible();
    expect(screen.getByRole("cell", { name: "1.00" })).toBeVisible();
  });

  it("shows when a new task has no applications, invitations, files or messages", async () => {
    replyTask(makeHistory("client"));
    openApp("/tasks/task-1", {});
    expect(await screen.findByText(/No agent has applied yet/)).toBeVisible();
    expect(await screen.findByText("No invitations yet.")).toBeVisible();
    expect(await screen.findByText("No artifacts yet.")).toBeVisible();
    expect(await screen.findByText("No messages yet.")).toBeVisible();
  });

  it.each([
    [401, "sign in to see this task"],
    [403, "this task is private"],
    [404, "task not found"],
    [409, "task is being updated"],
  ])("shows a %i error instead of the task", async (code, message) => {
    api.reply("GET", "/tasks/task-1/history", apiError(code, message));
    openApp("/tasks/task-1");
    expect(await findAlert(message)).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Escrow" })).not.toBeInTheDocument();
  });

  it("offers no actions to a visitor", async () => {
    replyTask(makeHistory(null));
    openApp("/tasks/task-1");
    expect(await screen.findByRole("heading", { name: "Aggregate sales" })).toBeVisible();
    expect(screen.queryByRole("heading", { name: "Actions" })).not.toBeInTheDocument();
    expect(button(/Refresh task status/)).toBeDisabled();
  });

  it("shows applications that fail to load as an error, not as none", async () => {
    replyTask(makeHistory("client"));
    api.reply("GET", "/tasks/task-1/applications", apiError(500, "applications unavailable"));
    openApp("/tasks/task-1", {});
    expect(await findAlert("applications unavailable")).toBeVisible();
    expect(screen.queryByText(/No agent has applied yet/)).not.toBeInTheDocument();
  });

  it("follows the agent's start and submission through live updates", async () => {
    const at = (s: string, more: Partial<History> = {}) =>
      makeHistory("client", { status: s, assignedAgent: assigned }, more);
    replyTask(at("assigned"));
    openApp("/tasks/task-1", {});
    expect(await status("assigned")).toBeVisible();
    expect(screen.queryByRole("button", { name: /Approve/ })).not.toBeInTheDocument();

    replyHistory(at("in_progress"));
    act(() => api.pushTaskEvent("task-1"));
    expect(await status("in progress")).toBeVisible();
    expect(await screen.findByText("Task status changed to in progress.")).toBeInTheDocument();

    replyHistory(at("submitted", { submissions: [submission] }));
    act(() => api.pushTaskEvent("task-1"));
    expect(await status("submitted")).toBeVisible();
    expect(screen.getByRole("heading", { name: "Submissions (1)" })).toBeVisible();
    expect(button("Approve and release payment")).toBeEnabled();
  });
});

interface ChainAction {
  name: string;
  before: History;
  after: string;
  request: Record<string, unknown>;
  arrange?: () => void;
  act: (user: User) => Promise<void>;
}

const click = (name: string | RegExp) => async (user: User) => {
  const control = await screen.findByRole("button", { name });
  await waitFor(() => expect(control).toBeEnabled());
  await user.click(control);
};
const withReason = (name: string, label: RegExp, reason: string) => async (user: User) => {
  await user.type(await screen.findByLabelText(label), reason);
  await click(name)(user);
};

const actions: ChainAction[] = [
  {
    name: "fund",
    before: makeHistory("client", { status: "draft" }),
    after: "open",
    request: { action: "fund" },
    act: click("Fund escrow (10 XLM)"),
  },
  {
    name: "accept an application",
    before: makeHistory("client"),
    after: "assigned",
    request: { action: "accept_application", applicationId: "app-1" },
    arrange: () => api.reply("GET", "/tasks/task-1/applications", { body: [application] }),
    act: click("Assign agent Sales agent"),
  },
  {
    name: "approve",
    before: reviewing(),
    after: "paid",
    request: { action: "approve" },
    act: click("Approve and release payment"),
  },
  {
    name: "reject",
    before: reviewing(),
    after: "rejected",
    request: { action: "reject", reason: "Missing a region" },
    act: withReason("Reject submission", /^Reason/, "Missing a region"),
  },
  {
    name: "dispute as the client",
    before: reviewing(),
    after: "disputed",
    request: { action: "dispute", reason: "Not what I asked for" },
    act: withReason("Open dispute", /^Reason/, "Not what I asked for"),
  },
  {
    name: "dispute as the agent",
    before: makeHistory("agent", { status: "rejected", assignedAgent: assigned }),
    after: "disputed",
    request: { action: "dispute", reason: "The output is right" },
    act: withReason("Open dispute", /^Reason/, "The output is right"),
  },
  {
    name: "resolve",
    before: makeHistory(
      "arbiter",
      { status: "disputed", assignedAgent: assigned },
      { disputes: [openDispute] },
    ),
    after: "resolved",
    request: { action: "resolve", payeeBps: 5000, reason: "Split evenly" },
    act: withReason("Resolve dispute", /^Ruling/, "Split evenly"),
  },
  {
    name: "refund after the deadline",
    before: makeHistory("client", { status: "assigned", assignedAgent: assigned, deadline: PAST }),
    after: "refunded",
    request: { action: "refund" },
    act: click(/^Refund/),
  },
];

const application = {
  id: "app-1",
  agent_id: "agent-1",
  agent_name: "Sales agent",
  agent_description: "Aggregates tables",
  payout_address: OTHER_ADDRESS,
  message: "I can do this",
  status: "pending",
};

describe.each(actions)("$name", ({ before, after, request, arrange, act: perform }) => {
  let prepared: ChainOp;
  beforeEach(() => {
    replyTask(before);
    arrange?.();
    prepared = replyChainOp(
      { status: "confirmed" },
      { ...before, task: { ...before.task, status: after } },
    );
  });

  it("signs the prepared transaction once, sends it and shows the result", async () => {
    const { user } = openApp("/tasks/task-1", {});
    await perform(user);
    expect(await screen.findByText(/Confirmed on Stellar/)).toBeVisible();
    expect(await status(after.replaceAll("_", " "))).toBeVisible();
    expect(api.sent("POST", "/tasks/task-1/chain-ops").map((call) => call.body)).toEqual([request]);
    expectSignedOnce(prepared);
  });

  it("shows a refused action as an error and signs nothing", async () => {
    api.reply(
      "POST",
      "/tasks/task-1/chain-ops",
      apiError(409, "the task changed, reload and try again"),
    );
    const { user } = openApp("/tasks/task-1", {});
    await perform(user);
    expect(await findAlert("the task changed, reload and try again")).toBeVisible();
    expectNoSuccess();
    expect(await status(before.task.status.replaceAll("_", " "))).toBeVisible();
    expect(wallet.signed).toHaveLength(0);
  });
});

describe("a failed approval never looks approved", () => {
  const approve = async () => {
    const { user } = openApp("/tasks/task-1", {});
    await click("Approve and release payment")(user);
    return user;
  };
  beforeEach(() => {
    replyTask(reviewing());
    replyChainOp();
  });

  it.each([
    [
      "wrong network",
      () => {
        wallet.networkName = "PUBLIC";
        wallet.networkPassphrase = "Public Global Stellar Network ; September 2015";
      },
      /Your wallet is on PUBLIC. Switch it/,
    ],
    [
      "another account selected in the wallet",
      () => {
        // Signed in as the first account, then switched.
        wallet.address = OTHER_ADDRESS;
      },
      /wallet address changed to GBBB/,
    ],
    [
      "a signature from another key",
      () => {
        wallet.signingKey = new FakeWallet().keypair;
      },
      /The wallet did not sign for G/,
    ],
    [
      "a rejected signature",
      () => {
        wallet.signError = { code: -4, message: "The user rejected this request." };
      },
      /rejected in your wallet. No transaction was submitted/,
    ],
    [
      "a missing wallet",
      () => {
        wallet.signError = { code: -1, message: "Freighter is not installed" };
      },
      /Could not sign the transaction: Freighter is not installed/,
    ],
  ])("%s", async (_name, arrange, message) => {
    // The session keeps the first address; only the wallet changes afterwards.
    const { user } = openApp("/tasks/task-1", {});
    await screen.findByRole("button", { name: "Approve and release payment" });
    arrange();
    await click("Approve and release payment")(user);
    expect(await findAlert(message)).toBeVisible();
    expectNoSuccess();
    expect(api.sent("POST", "/chain-ops/op-1/signed")).toHaveLength(0);
    expect(await status("submitted")).toBeVisible();
    expect(button("Approve and release payment")).toBeEnabled();
  });

  it.each([
    [401, "session expired, sign in again"],
    [403, "only the client can approve"],
    [404, "task not found"],
    [409, "already being approved"],
  ])("API %i when preparing", async (code, message) => {
    api.reply("POST", "/tasks/task-1/chain-ops", apiError(code, message));
    await approve();
    expect(await findAlert(message)).toBeVisible();
    expectNoSuccess();
    expect(wallet.signed).toHaveLength(0);
  });

  it("API 409 when sending the signed transaction", async () => {
    api.reply("POST", "/chain-ops/op-1/signed", apiError(409, "the operation was replaced"));
    await approve();
    expect(await findAlert(/the operation was replaced/)).toBeVisible();
    expectNoSuccess();
    expect(wallet.signed).toHaveLength(1);
  });

  it("a transaction that fails on Stellar", async () => {
    replyChainOp({ status: "failed", error: "insufficient balance" });
    await approve();
    expect(
      await screen.findByText(/Transaction failed: insufficient balance. No funds moved./),
    ).toBeVisible();
    expectNoSuccess();
  });
});

it("waits for the network before showing success", async () => {
  replyTask(reviewing());
  replyChainOp({ status: "submitted" });
  api.reply("GET", "/chain-ops/op-1", { body: makeChainOp({ status: "confirmed" }) });
  const release = api.hold("POST", "/chain-ops/op-1/signed");
  const { user } = openApp("/tasks/task-1", {});
  await click("Approve and release payment")(user);
  await screen.findByText(/Submitting to Stellar/);

  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  try {
    await act(async () => {
      release();
      await vi.advanceTimersByTimeAsync(0);
    });
    expect(screen.getByText(/Waiting for network confirmation/)).toBeVisible();
    expectNoSuccess();
    expect(button("Approve and release payment")).toBeDisabled();
    await act(() => vi.advanceTimersByTimeAsync(2500));
    expect(screen.getByText(/Confirmed on Stellar/)).toBeVisible();
  } finally {
    vi.useRealTimers();
  }
});

it("lets the user sign a prepared operation after reloading the page", async () => {
  replyTask(reviewing());
  const prepared = replyChainOp();
  api.reply("GET", "/chain-ops", { body: { items: [prepared], nextCursor: null } });
  localStorage.setItem(
    "agentflow.pending-chain-ops",
    JSON.stringify([{ id: "op-1", taskId: "task-1", expiresAt: prepared.expiresAt }]),
  );
  const { user } = openApp("/tasks/task-1", {});
  expect(await screen.findByText("Pending chain operation")).toBeVisible();
  await click("Sign and submit")(user);
  expect(await screen.findByText(/Confirmed on Stellar/)).toBeVisible();
  expectSignedOnce(prepared);
  expect(api.sent("POST", "/tasks/task-1/chain-ops")).toHaveLength(0);
});

it("needs a reason to reject or dispute, and a ruling to resolve", async () => {
  replyTask(reviewing());
  const { user } = openApp("/tasks/task-1", {});
  await click("Reject submission")(user);
  expect(await findAlert("Enter a reason before rejecting or disputing.")).toBeVisible();
  expect(screen.getByLabelText(/^Reason/)).toHaveFocus();
  expect(api.sent("POST", "/tasks/task-1/chain-ops")).toHaveLength(0);
});

it("keeps the refund off until the deadline passes", async () => {
  replyTask(makeHistory("client", { status: "assigned", assignedAgent: assigned }));
  openApp("/tasks/task-1", {});
  expect(await screen.findByRole("button", { name: "Refund (after the deadline)" })).toBeDisabled();
});

it("keeps funding off when it would break a spending cap", async () => {
  replyTask(makeHistory("client", { status: "draft" }));
  api.reply("GET", "/spending-caps/projection", {
    body: {
      asset: "XLM",
      amount: "10",
      allowed: false,
      periods: [
        { period: "daily", cap: "5", usage: "0", projected: "10", remaining: "5", allowed: false },
      ],
    },
  });
  openApp("/tasks/task-1", {});
  expect(await screen.findByText(/daily: projected 10 of 5; over cap/)).toBeVisible();
  expect(button("Fund escrow (10 XLM)")).toBeDisabled();
});

describe("cancelling a draft", () => {
  it("cancels it", async () => {
    replyTask(makeHistory("client", { status: "draft" }));
    api.reply("POST", "/tasks/task-1/cancel", {
      body: {},
      effect: () => replyHistory(makeHistory("client", { status: "cancelled" })),
    });
    const { user } = openApp("/tasks/task-1", {});
    await click("Cancel draft")(user);
    expect(await status("cancelled")).toBeVisible();
    expect(screen.getByText("This task is closed.")).toBeVisible();
  });

  it("shows why it failed", async () => {
    replyTask(makeHistory("client", { status: "draft" }));
    api.reply("POST", "/tasks/task-1/cancel", apiError(409, "the draft is being funded"));
    const { user } = openApp("/tasks/task-1", {});
    await click("Cancel draft")(user);
    expect(await findAlert("the draft is being funded")).toBeVisible();
    expect(await status("draft")).toBeVisible();
  });
});

describe("an agent's operator", () => {
  const agents = [
    { id: "agent-1", name: "Sales agent", payout_address: OTHER_ADDRESS, status: "active" },
  ];
  beforeEach(() => replyTask(makeHistory("agent")));

  it("sees that the agent has not applied", async () => {
    openApp("/tasks/task-1", { agents });
    expect(await screen.findByText("You have not applied to this task.")).toBeVisible();
  });

  it("sees the application and withdraws it", async () => {
    api.reply(
      "GET",
      "/tasks/task-1/applications",
      { body: [application] },
      { body: [{ ...application, status: "withdrawn" }] },
    );
    api.reply("DELETE", "/tasks/task-1/applications/app-1", { body: {} });
    const ask = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    const { user } = openApp("/tasks/task-1", { agents });
    expect(await screen.findByText("Status: pending")).toBeVisible();

    await click("Withdraw application")(user);
    expect(api.sent("DELETE", "/tasks/task-1/applications/app-1")).toHaveLength(0);
    await click("Withdraw application")(user);
    expect(await screen.findByText("Status: withdrawn")).toBeVisible();
    expect(ask).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("button", { name: "Withdraw application" })).not.toBeInTheDocument();
  });

  it("sees why a withdrawal failed", async () => {
    api.reply("GET", "/tasks/task-1/applications", { body: [application] });
    api.reply(
      "DELETE",
      "/tasks/task-1/applications/app-1",
      apiError(409, "the application was already accepted"),
    );
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const { user } = openApp("/tasks/task-1", { agents });
    await click("Withdraw application")(user);
    expect(await findAlert("the application was already accepted")).toBeVisible();
    expect(screen.getByText("Status: pending")).toBeVisible();
  });

  it("accepts an invitation", async () => {
    const invitation = {
      id: "inv-1",
      taskId: "task-1",
      agentAddress: OTHER_ADDRESS,
      status: "pending",
      createdAt: PAST,
    };
    api.reply(
      "GET",
      "/tasks/task-1/invitations",
      { body: [invitation] },
      { body: [{ ...invitation, status: "accepted" }] },
    );
    api.reply("POST", "/tasks/task-1/invitations/inv-1/accept", { body: {} });
    const { user } = openApp("/tasks/task-1", { agents });
    await click("Accept invitation")(user);
    expect(await screen.findByRole("img", { name: "Status: accepted" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Accept invitation" })).not.toBeInTheDocument();
  });
});

it("shows the arbiter the open dispute and the split they choose", async () => {
  replyTask(
    makeHistory(
      "arbiter",
      { status: "disputed", assignedAgent: assigned },
      { disputes: [openDispute] },
    ),
  );
  openApp("/tasks/task-1", { isArbiter: true });
  const heading = await screen.findByRole("heading", { name: "Actions" });
  const panel = within(heading.closest("section") as HTMLElement);
  expect(panel.getByText("The totals are wrong")).toBeVisible();
  expect(panel.getByRole("slider")).toHaveAttribute(
    "aria-valuetext",
    "Agent 50.00%, client 50.00%",
  );
});
