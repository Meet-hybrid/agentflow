/**
 * Renders the app at a URL: the real routes, layout, session and wallet code,
 * with only the API and the wallet extension replaced.
 */
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { createMemoryRouter, RouterProvider } from "react-router";
import { afterEach, beforeEach, expect, vi } from "vitest";
import type { AppConfig, ChainOp, DisputeCaseView, Task } from "../src/api.ts";
import { setToken } from "../src/api.ts";
import type { History } from "../src/pages/TaskDetail.tsx";
import { routes } from "../src/routes.tsx";
import { SessionProvider } from "../src/session.tsx";
import { FakeApi, FakeWallet, TESTNET, unsignedTransaction } from "./helpers.ts";

const current = vi.hoisted(() => {
  // In test mode wallet.ts signs by itself; these tests need the code users run.
  vi.stubEnv("MODE", "production");
  return { wallet: null as unknown as import("./helpers.ts").FakeWallet };
});

vi.mock("@creit.tech/stellar-wallets-kit/sdk", () => ({
  StellarWalletsKit: {
    init: () => {},
    setNetwork: () => {},
    authModal: () => current.wallet.authModal(),
    fetchAddress: () => current.wallet.fetchAddress(),
    getNetwork: () => current.wallet.getNetwork(),
    signTransaction: (xdr: string, options: { networkPassphrase: string }) =>
      current.wallet.signTransaction(xdr, options),
  },
}));
vi.mock("@creit.tech/stellar-wallets-kit/modules/albedo", () => ({ AlbedoModule: class {} }));
vi.mock("@creit.tech/stellar-wallets-kit/modules/freighter", () => ({
  FreighterModule: class {},
}));
vi.mock("@creit.tech/stellar-wallets-kit/modules/xbull", () => ({ xBullModule: class {} }));

export let api: FakeApi;
export let wallet: FakeWallet;

beforeEach(() => {
  api = new FakeApi();
  api.install();
  wallet = new FakeWallet();
  current.wallet = wallet;
  api.reply("GET", "/config", { body: config });
  api.reply("GET", "/notifications/unread-count", { body: { count: 0 } });
});

afterEach(() => {
  cleanup();
  api.restore();
  setToken(null);
  sessionStorage.clear();
  localStorage.clear();
  vi.restoreAllMocks();
  expect(api.unexpected).toEqual([]);
});

export const CONTRACT = `C${"A".repeat(55)}`;
export const OTHER_ADDRESS = `G${"B".repeat(55)}`;
/** Dates far from today, so no result depends on when the tests run. */
export const FUTURE = "2099-01-01T00:00:00.000Z";
export const PAST = "2020-01-01T00:00:00.000Z";

const config: AppConfig = {
  network: TESTNET,
  rpcUrl: "http://rpc.invalid",
  escrowContractId: CONTRACT,
  arbiter: OTHER_ADDRESS,
  assets: [{ code: "XLM", contractId: CONTRACT, decimals: 7 }],
  artifacts: { maxBytes: 1024, maxPerTask: 20, contentTypes: ["text/plain"] },
  sponsorshipEnabled: false,
};

interface User {
  isArbiter?: boolean;
  agents?: { id: string; name: string; payout_address: string; status: string }[];
}

export function replyMe({ isArbiter = false, agents = [] }: User = {}) {
  api.reply("GET", "/me", {
    body: { kind: "user", user: { id: "user-1", address: wallet.address, isArbiter }, agents },
  });
}

/** Opens the app at `path`, signed in when `user` is given. */
export function openApp(path: string, user?: User) {
  if (user) {
    sessionStorage.setItem("agentflow.session", "session-token");
    replyMe(user);
  }
  const router = createMemoryRouter(routes, { initialEntries: [path] });
  render(
    <SessionProvider>
      <RouterProvider router={router} />
    </SessionProvider>,
  );
  return { router, user: userEvent.setup() };
}

/** Waits for an alert with this text. Empty live regions are also alerts. */
export async function findAlert(text: string | RegExp) {
  return screen.findByText(text, { selector: '[role="alert"]' });
}

export function button(name: string | RegExp) {
  return screen.getByRole("button", { name });
}

export function makeTask(overrides: Partial<Task> = {}): Task {
  return {
    id: "task-1",
    onchainId: "ab".repeat(32),
    title: "Aggregate sales",
    description: "Group sales by region",
    acceptanceCriteria: "Matches the recomputed table",
    category: "general",
    taskType: "csv-aggregate",
    spec: {
      type: "csv-aggregate",
      version: 1,
      csv: "region,amount\neu,1\n",
      groupBy: "region",
      metrics: [{ column: "amount", op: "sum" }],
      decimals: 2,
    },
    specSha256: "a".repeat(64),
    status: "open",
    reward: { asset: "XLM", assetContract: CONTRACT, amount: "10", baseUnits: "100000000" },
    deadline: FUTURE,
    constraints: { maxDurationSeconds: 60 },
    client: { id: "user-1", address: OTHER_ADDRESS },
    assignedAgent: null,
    rejections: 0,
    reviewWindowSeconds: 300,
    submittedAt: null,
    escrow: { contractId: CONTRACT, network: TESTNET },
    createdAt: PAST,
    updatedAt: PAST,
    ...overrides,
  };
}

export function makeHistory(
  role: History["role"],
  task: Partial<Task> = {},
  overrides: Partial<History> = {},
): History {
  return {
    task: makeTask(task),
    role,
    events: [],
    chainOps: [],
    submissions: [],
    reviews: [],
    disputes: [],
    agentRuns: [],
    ...overrides,
  };
}

const noEvidence = { statement: null, links: [], updatedAt: null };
const disputeCase: Omit<DisputeCaseView, "task"> = {
  disputedAt: PAST,
  resolvedAt: null,
  disputeStatus: "open",
  disputeReason: "The totals are wrong",
  onchainEvidenceDigest: null,
  client: noEvidence,
  payee: noEvidence,
  myParty: null,
  canEdit: false,
  locked: false,
};

/** Sets what the task page sees from its next load on. */
export function replyHistory(history: History) {
  api.reply("GET", "/tasks/task-1/history", { body: history });
}

/** Prepares every request the task page makes. */
export function replyTask(history: History) {
  replyHistory(history);
  api.reply("GET", "/tasks/task-1/invitations", { body: [] });
  api.reply("GET", "/tasks/task-1/artifacts", { body: [] });
  api.reply("GET", "/tasks/task-1/applications", { body: [] });
  api.reply("GET", "/tasks/task-1/messages", { body: { items: [], nextCursor: null } });
  api.reply("GET", "/tasks/task-1/review", { body: null });
  api.reply("GET", "/tasks/task-1/dispute-case", { body: disputeCase });
  api.reply("GET", "/chain-ops", { body: { items: [], nextCursor: null } });
  api.reply("GET", "/spending-caps/projection", {
    body: {
      asset: "XLM",
      amount: "10",
      allowed: true,
      periods: [
        { period: "daily", cap: "50", usage: "0", projected: "10", remaining: "40", allowed: true },
      ],
    },
  });
}

export function makeChainOp(overrides: Partial<ChainOp> = {}): ChainOp {
  return {
    id: "op-1",
    taskId: "task-1",
    action: "approve",
    status: "prepared",
    signer: wallet.address,
    txHash: "c".repeat(64),
    xdr: unsignedTransaction(wallet.address),
    expiresAt: FUTURE,
    error: null,
    ...overrides,
  };
}

/** Prepares a chain action: the transaction to sign, its result, and the task afterwards. */
export function replyChainOp(
  result: Partial<ChainOp> = { status: "confirmed" },
  after?: History,
): ChainOp {
  const prepared = makeChainOp();
  api.reply("POST", "/tasks/task-1/chain-ops", { status: 201, body: prepared });
  api.reply("POST", "/chain-ops/op-1/signed", {
    body: makeChainOp({ xdr: undefined, ...result }),
    effect: () => after && replyHistory(after),
  });
  return prepared;
}

/** The prepared transaction was signed once, and that signed result was sent once. */
export function expectSignedOnce(prepared: ChainOp) {
  expect(wallet.signed.map((s) => s.xdr)).toEqual([prepared.xdr]);
  expect(api.sent("POST", "/chain-ops/op-1/signed").map((call) => call.body)).toEqual([
    { signedXdr: wallet.signed[0]?.signedXdr, sponsor: false },
  ]);
}

/** Nothing on the page says the action worked. */
export function expectNoSuccess() {
  expect(screen.queryByText(/Confirmed on Stellar/)).not.toBeInTheDocument();
}
