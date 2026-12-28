import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import path from "node:path";
import { after, before, test } from "node:test";
import {
  Address,
  Keypair,
  Networks,
  nativeToScVal,
  SorobanDataBuilder,
  scValToNative,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { type Browser, type BrowserContext, chromium, type Page } from "playwright";
import { hashPassword } from "../src/app/admin/session.ts";

const ROOT = path.resolve(import.meta.dirname, "../../..");
const BOARD = path.resolve(ROOT, "apps/board");
const TEST_DIST_DIR = `.next-board-e2e-${randomUUID()}`;
const TEST_TSCONFIG_PATH = `.tsconfig-board-e2e-${randomUUID()}.json`;
const TEST_TSCONFIG_FILE = path.resolve(BOARD, TEST_TSCONFIG_PATH);
const AGENT_RULES_FILE = path.resolve(BOARD, "AGENTS.md");
const NEXT_ENV_FILE = path.resolve(BOARD, "next-env.d.ts");
const HAD_AGENT_RULES = existsSync(AGENT_RULES_FILE);
const NEXT_ENV_CONTENT = readFileSync(NEXT_ENV_FILE);
const NETWORK_PASSPHRASE = Networks.TESTNET;
const XLM = "CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC";
const CLIENT_KEY = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(11));
const AGENT_KEY = Keypair.fromRawEd25519Seed(new Uint8Array(32).fill(22));
const CLIENT = CLIENT_KEY.publicKey();
const AGENT = AGENT_KEY.publicKey();
const ARBITER = AGENT;
const LEDGER_NOW = Math.floor(Date.parse("2026-12-20T12:00:00Z") / 1000);
const LEDGER = 100;
const PASSWORD = "test-only-board-password";
const SESSION_SECRET = "board-integration-secret-".padEnd(48, "x");
const APP_COMMENT =
  "@alice applied to work on this issue as part of the Stellar Wave Program's 12th wave.\n\n<!-- wave:application-id:integration-test -->\n\n<!-- wave:app-text-start -->\n> I can take this issue\n<!-- wave:app-text-end -->";

type TaskState = "Funded" | "Assigned" | "Submitted" | "Released" | "Refunded" | "Disputed";
type FakeTask = {
  id: string;
  state: TaskState;
  client: string;
  token: string;
  amount: string;
  deadline: number;
  arbiter: string;
  reviewWindow: number;
  payee: string | null;
  evidence: string | null;
  submittedAt: number;
  rejections: number;
  rejectedAt: number;
};
type RpcMode = "success" | "rpc-error" | "rejected" | "failed" | "pending";

const keyPairFor = (address: string) => {
  if (address === CLIENT) return CLIENT_KEY;
  if (address === AGENT) return AGENT_KEY;
  throw new Error(`Unexpected fake RPC account ${address}`);
};

function appTask(id: string, state: TaskState, options: Partial<FakeTask> = {}): FakeTask {
  return {
    id,
    state,
    client: CLIENT,
    token: XLM,
    amount: "50000000",
    deadline: LEDGER_NOW + 3600,
    arbiter: ARBITER,
    reviewWindow: 900,
    payee: state === "Assigned" || state === "Submitted" ? AGENT : null,
    evidence: state === "Submitted" ? "ab".repeat(32) : null,
    submittedAt: state === "Submitted" ? LEDGER_NOW - 100 : 0,
    rejections: 0,
    rejectedAt: 0,
    ...options,
  };
}

function json(response: ServerResponse, status: number, data: unknown): void {
  response.writeHead(status, {
    "content-type": "application/json",
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "content-type",
    "access-control-allow-methods": "POST, OPTIONS",
  });
  response.end(JSON.stringify(data));
}

function rpcJson(response: ServerResponse, status: number, result: unknown): void {
  json(response, status, { jsonrpc: "2.0", id: 1, result });
}

function noContent(response: ServerResponse): void {
  response.writeHead(204, {
    "access-control-allow-origin": "*",
    "access-control-allow-headers": "content-type",
    "access-control-allow-methods": "POST, OPTIONS",
  });
  response.end();
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) chunks.push(Buffer.from(chunk));
  const body = Buffer.concat(chunks).toString("utf8");
  return body ? (JSON.parse(body) as Record<string, unknown>) : {};
}

function xdrBase64(value: { toXdr(format: "base64"): string }): string {
  return value.toXdr("base64");
}

const ZERO_HASH = new Uint8Array(32);
const HEADER = new xdr.LedgerHeader({
  ledgerVersion: 23,
  previousLedgerHash: ZERO_HASH,
  scpValue: new xdr.StellarValue({
    txSetHash: ZERO_HASH,
    closeTime: BigInt(LEDGER_NOW),
    upgrades: [],
    ext: xdr.StellarValueExt.stellarValueBasic(),
  }),
  txSetResultHash: ZERO_HASH,
  bucketListHash: ZERO_HASH,
  ledgerSeq: LEDGER,
  totalCoins: 0n,
  feePool: 0n,
  inflationSeq: 0,
  idPool: 0n,
  baseFee: 100,
  baseReserve: 5_000_000,
  maxTxSetSize: 100,
  skipList: [ZERO_HASH, ZERO_HASH, ZERO_HASH, ZERO_HASH],
  ext: xdr.LedgerHeaderExt.v0(),
});
const HEADER_HISTORY = new xdr.LedgerHeaderHistoryEntry({
  hash: ZERO_HASH,
  header: HEADER,
  ext: xdr.LedgerHeaderHistoryEntryExt.v0(),
});
const LEDGER_META = xdr.LedgerCloseMeta.v0(
  new xdr.LedgerCloseMetaV0({
    ledgerHeader: HEADER_HISTORY,
    txSet: new xdr.TransactionSet({ previousLedgerHash: ZERO_HASH, txs: [] }),
    txProcessing: [],
    upgradesProcessing: [],
    scpInfo: [],
  }),
);
const TRANSACTION_META = xdr.TransactionMeta.operations([]);
const SUCCESS_RESULT = new xdr.TransactionResult({
  feeCharged: 100n,
  result: xdr.TransactionResultResult.txSuccess([]),
  ext: xdr.TransactionResultExt.v0(),
});
const FAILED_RESULT = new xdr.TransactionResult({
  feeCharged: 100n,
  result: xdr.TransactionResultResult.txFailed([]),
  ext: xdr.TransactionResultExt.v0(),
});
const SIMULATION_DATA = new SorobanDataBuilder().build();

let rpcMode: RpcMode = "success";
let tasks = new Map<string, FakeTask>();
let sentTransactions = new Map<
  string,
  { status: "SUCCESS" | "FAILED" | "NOT_FOUND"; envelopeXdr: string }
>();
let rpcServer: Server;
let githubServer: Server;
let rpcUrl = "";
let githubUrl = "";
let appUrl = "";
let appProcess: ReturnType<typeof spawn> | null = null;
let appOutput = "";
let browser: Browser;
let nextIp = 0;
let githubIssues: Array<Record<string, unknown>>;
let githubPulls: Array<Record<string, unknown>>;
let githubReviews: Map<number, Array<Record<string, unknown>>>;
let githubActions: string[];

function resetGithub(): void {
  githubIssues = [
    {
      number: 101,
      title: "Wave issue missing complexity",
      html_url: "https://github.com/Meet-hybrid/agentflow/issues/101",
      state: "open",
      updated_at: "2026-12-20T11:00:00Z",
      comments: 1,
      assignees: [],
      labels: [{ name: "Stellar Wave" }],
    },
    {
      number: 102,
      title: "Assigned medium Wave issue",
      html_url: "https://github.com/Meet-hybrid/agentflow/issues/102",
      state: "open",
      updated_at: "2026-12-20T10:00:00Z",
      comments: 0,
      assignees: [{ login: "bob" }],
      labels: [{ name: "Stellar Wave" }, { name: "complexity: medium" }],
    },
    {
      number: 103,
      title: "Issue with no labels",
      html_url: "https://github.com/Meet-hybrid/agentflow/issues/103",
      state: "open",
      updated_at: "2026-12-20T09:00:00Z",
      comments: 0,
      assignees: [],
      labels: [],
    },
    {
      number: 104,
      title: "Closed Wave issue",
      html_url: "https://github.com/Meet-hybrid/agentflow/issues/104",
      state: "closed",
      updated_at: "2026-12-19T09:00:00Z",
      comments: 0,
      assignees: [{ login: "carol" }],
      labels: [{ name: "Stellar Wave" }, { name: "complexity: high" }],
    },
  ];
  githubPulls = [
    {
      number: 201,
      title: "Pull request targeting a protected branch",
      html_url: "https://github.com/Meet-hybrid/agentflow/pull/201",
      draft: false,
      user: { login: "alice" },
      base: { ref: "release" },
      head: { sha: "a".repeat(40), ref: "feature/release" },
      updated_at: "2026-12-20T11:00:00Z",
      state: "open",
      mergeable_state: "clean",
    },
    {
      number: 202,
      title: "Ready pull request",
      html_url: "https://github.com/Meet-hybrid/agentflow/pull/202",
      draft: false,
      user: { login: "bob" },
      base: { ref: "main" },
      head: { sha: "b".repeat(40), ref: "feature/ready" },
      updated_at: "2026-12-20T11:00:00Z",
      state: "open",
      mergeable_state: "clean",
    },
  ];
  githubReviews = new Map([
    [201, [{ user: { login: "maintainer" }, state: "APPROVED" }]],
    [202, []],
  ]);
  githubActions = [];
}

function taskResult(task: FakeTask): xdr.ScVal {
  const state = ["Funded", "Assigned", "Submitted", "Released", "Refunded", "Disputed"].indexOf(
    task.state,
  );
  const entries: Array<[string, xdr.ScVal]> = [
    ["client", new Address(task.client).toScVal()],
    ["token", new Address(task.token).toScVal()],
    ["amount", nativeToScVal(BigInt(task.amount), { type: "i128" })],
    ["deadline", nativeToScVal(BigInt(task.deadline), { type: "u64" })],
    ["arbiter", new Address(task.arbiter).toScVal()],
    ["review_window", nativeToScVal(BigInt(task.reviewWindow), { type: "u64" })],
    ["payee", task.payee ? new Address(task.payee).toScVal() : xdr.ScVal.scvVoid()],
    [
      "evidence",
      task.evidence
        ? nativeToScVal(Buffer.from(task.evidence, "hex"), { type: "bytes" })
        : xdr.ScVal.scvVoid(),
    ],
    ["submitted_at", nativeToScVal(BigInt(task.submittedAt), { type: "u64" })],
    ["rejections", nativeToScVal(task.rejections, { type: "u32" })],
    ["rejected_at", nativeToScVal(BigInt(task.rejectedAt), { type: "u64" })],
    ["state", nativeToScVal(state, { type: "u32" })],
  ];
  return xdr.ScVal.scvMap(
    entries.map(
      ([key, val]) => new xdr.ScMapEntry({ key: nativeToScVal(key, { type: "symbol" }), val }),
    ),
  );
}

function argument(args: xdr.ScVal[], index: number): xdr.ScVal {
  const value = args[index];
  if (!value) throw new Error(`Missing XDR argument ${index}`);
  return value;
}

function invocation(transactionXdr: string) {
  const transaction = TransactionBuilder.fromXDR(transactionXdr, NETWORK_PASSPHRASE);
  const invoke =
    transaction.toEnvelope().v1.tx.operations[0]?.body.invokeHostFunctionOp.hostFunction
      .invokeContract;
  if (!invoke) throw new Error("The fake RPC received a non-contract transaction.");
  return { transaction, name: invoke.functionName.toString(), args: invoke.args };
}

function callResult(name: string, args: xdr.ScVal[]): xdr.ScVal {
  if (name === "get_task") {
    const id = Buffer.from(scValToNative(argument(args, 0)) as Uint8Array).toString("hex");
    const task = tasks.get(id);
    if (!task) throw new Error("Error(Contract, #2)");
    return taskResult(task);
  }
  if (name === "balance") return nativeToScVal(100_000_000n, { type: "i128" });
  return xdr.ScVal.scvVoid();
}

function executeCall(name: string, args: xdr.ScVal[]): void {
  if (name === "fund") {
    const id = Buffer.from(scValToNative(argument(args, 0)) as Uint8Array).toString("hex");
    tasks.set(
      id,
      appTask(id, "Funded", {
        client: String(scValToNative(argument(args, 1))),
        token: String(scValToNative(argument(args, 2))),
        amount: String(scValToNative(argument(args, 3))),
        deadline: Number(scValToNative(argument(args, 4))),
      }),
    );
    return;
  }
  const id = Buffer.from(scValToNative(argument(args, 0)) as Uint8Array).toString("hex");
  const task = tasks.get(id);
  if (!task) throw new Error(`The fake RPC was asked to change missing task ${id}`);
  switch (name) {
    case "assign":
      task.payee = String(scValToNative(argument(args, 1)));
      task.state = "Assigned";
      break;
    case "submit":
      task.evidence = Buffer.from(scValToNative(argument(args, 1)) as Uint8Array).toString("hex");
      task.submittedAt = LEDGER_NOW;
      task.state = "Submitted";
      break;
    case "approve":
    case "claim":
      task.state = "Released";
      break;
    case "reject":
      task.state = "Assigned";
      task.rejections += 1;
      task.rejectedAt = LEDGER_NOW;
      break;
    case "abandon":
    case "refund":
      task.state = "Refunded";
      break;
    case "dispute":
      task.state = "Disputed";
      break;
    default:
      throw new Error(`Unhandled fake escrow action ${name}`);
  }
}

function simulationResponse(retval: xdr.ScVal): Record<string, unknown> {
  return {
    latestLedger: LEDGER,
    transactionData: xdrBase64(SIMULATION_DATA),
    minResourceFee: "0",
    results: [{ xdr: xdrBase64(retval), auth: [] }],
  };
}

function latestLedgerResponse(): Record<string, unknown> {
  return {
    id: "0".repeat(64),
    sequence: LEDGER,
    protocolVersion: 23,
    closeTime: new Date(LEDGER_NOW * 1000).toISOString(),
    headerXdr: xdrBase64(HEADER),
    metadataXdr: xdrBase64(LEDGER_META),
  };
}

function transactionResponse(
  hash: string,
  stored: { status: "SUCCESS" | "FAILED" | "NOT_FOUND"; envelopeXdr: string },
): Record<string, unknown> {
  if (stored.status === "NOT_FOUND")
    return {
      status: "NOT_FOUND",
      txHash: hash,
      latestLedger: LEDGER,
      latestLedgerCloseTime: new Date(LEDGER_NOW * 1000).toISOString(),
      oldestLedger: 1,
      oldestLedgerCloseTime: new Date(LEDGER_NOW * 1000).toISOString(),
    };
  return {
    status: stored.status,
    txHash: hash,
    ledger: LEDGER,
    createdAt: new Date(LEDGER_NOW * 1000).toISOString(),
    applicationOrder: 0,
    feeBump: false,
    envelopeXdr: stored.envelopeXdr,
    resultXdr: xdrBase64(stored.status === "SUCCESS" ? SUCCESS_RESULT : FAILED_RESULT),
    resultMetaXdr: xdrBase64(TRANSACTION_META),
    events: { contractEventsXdr: [], transactionEventsXdr: [] },
    latestLedger: LEDGER,
    latestLedgerCloseTime: new Date(LEDGER_NOW * 1000).toISOString(),
    oldestLedger: 1,
    oldestLedgerCloseTime: new Date(LEDGER_NOW * 1000).toISOString(),
  };
}

async function handleRpc(request: IncomingMessage, response: ServerResponse): Promise<void> {
  if (request.method === "OPTIONS") return noContent(response);
  if (request.url === "/__control/reset" && request.method === "POST") {
    const body = await readBody(request);
    const seeded = Array.isArray(body.tasks) ? (body.tasks as FakeTask[]) : [];
    tasks = new Map(seeded.map((task) => [task.id, { ...task }]));
    rpcMode = (body.mode as RpcMode | undefined) ?? "success";
    sentTransactions = new Map();
    return json(response, 200, { ok: true });
  }
  if (request.url === "/__control/mode" && request.method === "POST") {
    const body = await readBody(request);
    rpcMode = body.mode as RpcMode;
    return json(response, 200, { ok: true });
  }
  if (request.method !== "POST") return json(response, 405, { error: "POST required" });
  const body = await readBody(request);
  const method = body.method;
  const params = (body.params ?? {}) as Record<string, unknown>;
  if (method === "getLatestLedger") return rpcJson(response, 200, latestLedgerResponse());
  if (method === "getLedgers")
    return rpcJson(response, 200, {
      ledgers: [
        {
          sequence: LEDGER,
          hash: "0".repeat(64),
          ledgerCloseTime: String(LEDGER_NOW),
          headerXdr: xdrBase64(
            new xdr.LedgerHeaderHistoryEntry({
              hash: ZERO_HASH,
              header: HEADER,
              ext: xdr.LedgerHeaderHistoryEntryExt.v0(),
            }),
          ),
          metadataXdr: xdrBase64(LEDGER_META),
        },
      ],
      latestLedger: LEDGER,
      latestLedgerCloseTime: new Date(LEDGER_NOW * 1000).toISOString(),
      oldestLedger: 1,
      oldestLedgerCloseTime: new Date(LEDGER_NOW * 1000).toISOString(),
      cursor: "100",
    });
  if (method === "getEvents")
    return rpcJson(response, 200, {
      events: [],
      latestLedger: LEDGER,
      oldestLedger: 1,
      latestLedgerCloseTime: new Date(LEDGER_NOW * 1000).toISOString(),
      oldestLedgerCloseTime: new Date(LEDGER_NOW * 1000).toISOString(),
      cursor: `${BigInt(LEDGER) << 32n}-0`,
    });
  if (method === "getLedgerEntries") {
    const encodedKey = (params.keys as string[] | undefined)?.[0];
    if (!encodedKey) return rpcJson(response, 400, { error: "Missing ledger key" });
    const key = xdr.LedgerKey.fromXdr(encodedKey, "base64");
    if (key.type !== "account")
      return rpcJson(response, 200, { entries: [], latestLedger: LEDGER });
    const addressXdr = xdrBase64(key.account.accountId);
    const address = [CLIENT, AGENT].find(
      (candidate) => xdrBase64(keyPairFor(candidate).xdrPublicKey()) === addressXdr,
    );
    if (!address) return rpcJson(response, 404, { error: "Unknown test account" });
    const account = new xdr.AccountEntry({
      accountId: keyPairFor(address).xdrPublicKey(),
      balance: 10_000_000_000n,
      seqNum: 0n,
      numSubEntries: 0,
      inflationDest: null,
      flags: 0,
      homeDomain: "",
      thresholds: new Uint8Array([1, 0, 0, 0]),
      signers: [],
      ext: xdr.AccountEntryExt.v0(),
    });
    return rpcJson(response, 200, {
      entries: [
        {
          key: encodedKey,
          xdr: xdrBase64(xdr.LedgerEntryData.account(account)),
          lastModifiedLedgerSeq: 1,
        },
      ],
      latestLedger: LEDGER,
    });
  }
  if (method === "simulateTransaction") {
    if (rpcMode === "rpc-error")
      return rpcJson(response, 200, { error: "Fake RPC simulation error" });
    try {
      const { name, args } = invocation(String(params.transaction));
      let retval: xdr.ScVal;
      try {
        retval = callResult(name, args);
      } catch (error) {
        return rpcJson(response, 200, {
          error: error instanceof Error ? error.message : String(error),
        });
      }
      return rpcJson(response, 200, simulationResponse(retval));
    } catch (error) {
      return rpcJson(response, 500, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (method === "sendTransaction") {
    if (rpcMode === "rejected") return rpcJson(response, 200, { status: "ERROR" });
    try {
      const { transaction, name, args } = invocation(String(params.transaction));
      if (transaction.signatures.length === 0) return rpcJson(response, 200, { status: "ERROR" });
      const hash = transaction.hash().toString("hex");
      const status =
        rpcMode === "failed" ? "FAILED" : rpcMode === "pending" ? "NOT_FOUND" : "SUCCESS";
      if (status === "SUCCESS") executeCall(name, args);
      sentTransactions.set(hash, {
        status,
        envelopeXdr: xdrBase64(transaction.toEnvelope()),
      });
      return rpcJson(response, 200, { hash, status: "PENDING" });
    } catch (error) {
      return rpcJson(response, 500, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
  if (method === "getTransaction") {
    const hash = String(params.hash);
    const transaction = sentTransactions.get(hash);
    return rpcJson(
      response,
      200,
      transactionResponse(hash, transaction ?? { status: "NOT_FOUND", envelopeXdr: "" }),
    );
  }
  return rpcJson(response, 404, { error: `Unsupported fake RPC method ${String(method)}` });
}

function apiIssue(issue: Record<string, unknown>): Record<string, unknown> {
  const { number, title, html_url, state, updated_at, comments, assignees, labels } = issue;
  return { number, title, html_url, state, updated_at, comments, assignees, labels };
}

function waveNodes(): Array<Record<string, unknown>> {
  return [
    {
      number: 101,
      title: "Wave issue missing complexity",
      url: "https://github.com/Meet-hybrid/agentflow/issues/101",
      state: "OPEN",
      labels: { nodes: [{ name: "Stellar Wave" }] },
      timelineItems: { nodes: [] },
    },
    {
      number: 102,
      title: "Assigned medium Wave issue",
      url: "https://github.com/Meet-hybrid/agentflow/issues/102",
      state: "OPEN",
      labels: { nodes: [{ name: "Stellar Wave" }, { name: "complexity: medium" }] },
      timelineItems: {
        nodes: [
          {
            createdAt: "2026-12-17T12:00:00Z",
            assignee: { login: "bob" },
          },
        ],
      },
    },
    {
      number: 103,
      title: "Issue with no labels",
      url: "https://github.com/Meet-hybrid/agentflow/issues/103",
      state: "OPEN",
      labels: { nodes: [] },
      timelineItems: {
        nodes: [
          {
            createdAt: "2026-12-18T12:00:00Z",
            assignee: { login: "nobody" },
          },
        ],
      },
    },
    {
      number: 104,
      title: "Closed Wave issue",
      url: "https://github.com/Meet-hybrid/agentflow/issues/104",
      state: "CLOSED",
      labels: { nodes: [{ name: "Stellar Wave" }, { name: "complexity: high" }] },
      timelineItems: {
        nodes: [
          {
            createdAt: "2026-12-18T12:00:00Z",
            assignee: { login: "carol" },
          },
        ],
      },
    },
  ];
}

async function handleGithub(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const url = new URL(request.url ?? "/", githubUrl);
  const pathname = url.pathname;
  const method = request.method ?? "GET";
  if (pathname === "/graphql" && method === "POST") {
    return json(response, 200, {
      data: {
        repository: {
          issues: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: waveNodes() },
        },
      },
    });
  }
  if (pathname === "/user") return json(response, 200, { login: "maintainer" });
  if (pathname === "/search/issues") return json(response, 200, { total_count: 1 });

  const listMatch = /^\/repos\/Meet-hybrid\/agentflow\/issues$/.exec(pathname);
  if (listMatch && method === "GET") {
    const state = url.searchParams.get("state");
    const selected = githubIssues.filter((issue) => issue.state === state);
    const page = selected.map(apiIssue);
    return json(response, 200, page);
  }
  const commentMatch = /^\/repos\/Meet-hybrid\/agentflow\/issues\/(\d+)\/comments$/.exec(pathname);
  if (commentMatch) {
    return json(
      response,
      200,
      commentMatch[1] === "101"
        ? [
            {
              issue_url: "https://api.github.com/repos/Meet-hybrid/agentflow/issues/101",
              user: { login: "alice", type: "User" },
              created_at: "2026-12-20T11:00:00Z",
              body: APP_COMMENT,
            },
          ]
        : [],
    );
  }
  const issueMatch = /^\/repos\/Meet-hybrid\/agentflow\/issues\/(\d+)$/.exec(pathname);
  if (issueMatch && method === "GET") {
    const issue = githubIssues.find((candidate) => candidate.number === Number(issueMatch[1]));
    return issue ? json(response, 200, issue) : json(response, 404, { message: "Issue not found" });
  }
  const assigneeMatch = /^\/repos\/Meet-hybrid\/agentflow\/issues\/(\d+)\/assignees$/.exec(
    pathname,
  );
  if (assigneeMatch && (method === "POST" || method === "DELETE")) {
    const issue = githubIssues.find((candidate) => candidate.number === Number(assigneeMatch[1]));
    if (!issue) return json(response, 404, { message: "Issue not found" });
    const body = await readBody(request);
    const logins = Array.isArray(body.assignees) ? (body.assignees as string[]) : [];
    const existing = issue.assignees as Array<{ login: string }>;
    for (const login of logins) {
      if (method === "POST" && !existing.some((assignee) => assignee.login === login))
        existing.push({ login });
      if (method === "DELETE")
        issue.assignees = existing.filter((assignee) => assignee.login !== login);
    }
    return json(response, 200, { assignees: issue.assignees });
  }
  if (pathname === "/repos/Meet-hybrid/agentflow/pulls" && method === "GET")
    return json(
      response,
      200,
      githubPulls.map((pull) => {
        const { mergeable_state: _mergeableState, ...listPull } = pull;
        return listPull;
      }),
    );
  const pullMatch = /^\/repos\/Meet-hybrid\/agentflow\/pulls\/(\d+)$/.exec(pathname);
  if (pullMatch && method === "GET") {
    const pull = githubPulls.find((candidate) => candidate.number === Number(pullMatch[1]));
    return pull
      ? json(response, 200, {
          mergeable_state: pull.mergeable_state,
          state: pull.state,
          title: pull.title,
          base: pull.base,
          head: pull.head,
        })
      : json(response, 404, { message: "Pull request not found" });
  }
  const reviewsMatch = /^\/repos\/Meet-hybrid\/agentflow\/pulls\/(\d+)\/reviews$/.exec(pathname);
  if (reviewsMatch && method === "GET")
    return json(response, 200, githubReviews.get(Number(reviewsMatch[1])) ?? []);
  if (reviewsMatch && method === "POST") {
    githubReviews.set(Number(reviewsMatch[1]), [
      ...(githubReviews.get(Number(reviewsMatch[1])) ?? []),
      { user: { login: "maintainer" }, state: "APPROVED" },
    ]);
    return json(response, 200, { state: "APPROVED" });
  }
  const checksMatch = /^\/repos\/Meet-hybrid\/agentflow\/commits\/[^/]+\/check-runs$/.exec(
    pathname,
  );
  if (checksMatch)
    return json(response, 200, {
      check_runs: [{ name: "ci", status: "completed", conclusion: "success" }],
    });
  if (pathname === "/repos/Meet-hybrid/agentflow/actions/runs" && method === "GET")
    return json(response, 200, {
      workflow_runs: [
        {
          id: 901,
          name: "CI",
          head_sha: "b".repeat(40),
          head_branch: "feature/ready",
          html_url: "https://github.com/Meet-hybrid/agentflow/actions/runs/901",
          created_at: "2026-12-20T11:00:00Z",
          actor: { login: "alice" },
        },
      ],
    });
  const runApproval = /^\/repos\/Meet-hybrid\/agentflow\/actions\/runs\/(\d+)\/approve$/.exec(
    pathname,
  );
  if (runApproval && method === "POST") {
    githubActions.push(`approve-run-${runApproval[1]}`);
    return noContent(response);
  }
  const pullApproval = /^\/repos\/Meet-hybrid\/agentflow\/pulls\/(\d+)\/update-branch$/.exec(
    pathname,
  );
  if (pullApproval && method === "PUT") {
    githubActions.push(`update-branch-${pullApproval[1]}`);
    return noContent(response);
  }
  const mergeMatch = /^\/repos\/Meet-hybrid\/agentflow\/pulls\/(\d+)\/merge$/.exec(pathname);
  if (mergeMatch && method === "PUT") {
    githubActions.push(`merge-${mergeMatch[1]}`);
    return json(response, 200, { sha: "c".repeat(40) });
  }
  return json(response, 404, { message: `Unhandled fake GitHub request ${method} ${pathname}` });
}

async function startServer(server: Server): Promise<string> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Could not bind fake service.");
  return `http://127.0.0.1:${address.port}`;
}

async function stopServer(server: Server): Promise<void> {
  server.closeAllConnections();
  if (!server.listening) return;
  server.close();
  await once(server, "close");
}

async function waitForApp(): Promise<void> {
  const started = Date.now();
  while (Date.now() - started < 90_000) {
    if (appProcess?.exitCode !== null && appProcess?.exitCode !== undefined)
      throw new Error(`Next.js exited (${appProcess.exitCode}).\n${appOutput}`);
    try {
      const response = await fetch(`${appUrl}/tasks`);
      if (response.ok) return;
      if (response.status >= 500)
        throw new Error(`Next.js returned ${response.status}.\n${appOutput}`);
    } catch (error) {
      if (error instanceof Error && error.message.startsWith("Next.js returned")) throw error;
    }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`Next.js did not start.\n${appOutput}`);
}

async function resetRpc(options: { tasks?: FakeTask[]; mode?: RpcMode } = {}): Promise<void> {
  const response = await fetch(`${rpcUrl}/__control/reset`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ tasks: options.tasks ?? [], mode: options.mode ?? "success" }),
  });
  assert.equal(response.status, 200);
}

async function setRpcMode(mode: RpcMode): Promise<void> {
  const response = await fetch(`${rpcUrl}/__control/mode`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ mode }),
  });
  assert.equal(response.status, 200);
}

async function withPage(
  url: string,
  walletAddress: string,
  run: (page: Page) => Promise<void>,
): Promise<void> {
  const context: BrowserContext = await browser.newContext({
    extraHTTPHeaders: { "x-forwarded-for": `198.51.100.${(++nextIp % 200) + 1}` },
  });
  await context.route("**/*", (route) => {
    const host = new URL(route.request().url()).hostname;
    return host === "127.0.0.1" || host === "localhost" ? route.continue() : route.abort();
  });
  const page = await context.newPage();
  page.setDefaultTimeout(20_000);
  page.setDefaultNavigationTimeout(60_000);
  await page.exposeFunction("__agentflowSignTestTransaction", async (transactionXdr: string) => {
    const transaction = TransactionBuilder.fromXDR(transactionXdr, NETWORK_PASSPHRASE);
    transaction.sign(keyPairFor(walletAddress));
    return transaction.toXDR();
  });
  await page.addInitScript((address: string) => {
    const injected = window as Window & {
      __agentflowTestWallet?: {
        connect: () => Promise<string>;
        sign: (xdr: string, requestedAddress: string) => Promise<string>;
      };
      __agentflowWalletRejection?: string;
      __agentflowSignTestTransaction: (xdr: string) => Promise<string>;
    };
    injected.__agentflowTestWallet = {
      connect: async () => address,
      sign: async (xdr, requestedAddress) => {
        if (injected.__agentflowWalletRejection) {
          const message = injected.__agentflowWalletRejection;
          delete injected.__agentflowWalletRejection;
          throw new Error(message);
        }
        if (requestedAddress !== address) throw new Error("The test wallet address changed.");
        return injected.__agentflowSignTestTransaction(xdr);
      },
    };
  }, walletAddress);
  try {
    await page.goto(`${appUrl}${url}`, { waitUntil: "domcontentloaded" });
    await run(page);
  } catch (error) {
    if (error instanceof Error) error.message += `\nNext.js output:\n${appOutput}`;
    throw error;
  } finally {
    await context.close();
  }
}

async function connectWallet(page: Page, expectedAddress = CLIENT): Promise<void> {
  const connect = page.getByRole("button", { name: "Connect Freighter" });
  const connected = page.getByRole("button", { name: "Get testnet XLM" });
  for (let attempt = 0; attempt < 80; attempt++) {
    if (await connected.isVisible().catch(() => false)) break;
    if (await connect.isVisible().catch(() => false)) await connect.click();
    await page.waitForTimeout(250);
  }
  await connected.waitFor();
  await page.getByText(expectedAddress, { exact: true }).last().waitFor();
}

async function openTask(page: Page, id: string, address: string): Promise<void> {
  await page.goto(`${appUrl}/tasks?task=${id}`, { waitUntil: "domcontentloaded" });
  await page.locator(".badge").waitFor();
  await connectWallet(page, address);
  if (address !== CLIENT) await page.getByText(address, { exact: true }).first().waitFor();
}

async function signIn(page: Page): Promise<void> {
  await page.goto(`${appUrl}/admin`, { waitUntil: "domcontentloaded" });
  await fillPassword(page, PASSWORD);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page
    .getByText("Assign issues, approve workflows and merge pull requests.", { exact: false })
    .waitFor();
}

async function fillPassword(page: Page, password: string): Promise<void> {
  const input = page.getByLabel("Password");
  const submit = page.getByRole("button", { name: "Sign in" });
  for (let attempt = 0; attempt < 300; attempt++) {
    await input.fill("");
    await input.fill(password);
    if (await submit.isEnabled()) return;
    await page.waitForTimeout(50);
  }
  throw new Error(
    `The admin login form did not enable after entering a password (input length: ${(await input.inputValue()).length}; button disabled: ${await submit.isDisabled()}).`,
  );
}

before(async () => {
  resetGithub();
  rpcServer = createServer((request, response) => {
    void handleRpc(request, response).catch((error: unknown) => {
      json(response, 500, { error: error instanceof Error ? error.message : String(error) });
    });
  });
  githubServer = createServer((request, response) => {
    void handleGithub(request, response).catch((error: unknown) => {
      json(response, 500, { error: error instanceof Error ? error.message : String(error) });
    });
  });
  rpcUrl = await startServer(rpcServer);
  githubUrl = await startServer(githubServer);

  const portProbe = createServer();
  const probeUrl = await startServer(portProbe);
  await stopServer(portProbe);
  const port = new URL(probeUrl).port;
  appUrl = `http://localhost:${port}`;
  writeFileSync(TEST_TSCONFIG_FILE, readFileSync(path.resolve(BOARD, "tsconfig.json")));
  const passwordHash = hashPassword(PASSWORD, Buffer.alloc(16, 7));
  appProcess = spawn(process.execPath, ["node_modules/next/dist/bin/next", "dev", "-p", port], {
    cwd: BOARD,
    env: {
      ...process.env,
      BOARD_TEST_MODE: "1",
      BOARD_TEST_GITHUB_URL: githubUrl,
      BOARD_TEST_DIST_DIR: TEST_DIST_DIR,
      BOARD_TEST_TSCONFIG_PATH: TEST_TSCONFIG_PATH,
      NEXT_PUBLIC_BOARD_TEST_MODE: "1",
      NEXT_PUBLIC_BOARD_TEST_RPC_URL: rpcUrl,
      GITHUB_TOKEN: "fake-read-token",
      GITHUB_ADMIN_TOKEN: "fake-admin-token",
      ADMIN_PASSWORD_HASH: passwordHash,
      ADMIN_SESSION_SECRET: SESSION_SECRET,
      NEXT_TELEMETRY_DISABLED: "1",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  appProcess.stdout?.on("data", (chunk: Buffer) => {
    appOutput = `${appOutput}${chunk.toString()}`.slice(-12_000);
  });
  appProcess.stderr?.on("data", (chunk: Buffer) => {
    appOutput = `${appOutput}${chunk.toString()}`.slice(-12_000);
  });
  await waitForApp();
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  if (browser) await browser.close();
  if (appProcess && appProcess.exitCode === null) {
    const exited = once(appProcess, "exit");
    appProcess.kill("SIGTERM");
    await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 10_000))]);
  }
  await stopServer(rpcServer);
  await stopServer(githubServer);
  try {
    rmSync(path.resolve(BOARD, TEST_DIST_DIR), {
      recursive: true,
      force: true,
      maxRetries: 20,
      retryDelay: 250,
    });
    rmSync(TEST_TSCONFIG_FILE, { force: true, maxRetries: 20, retryDelay: 250 });
    if (!HAD_AGENT_RULES)
      rmSync(AGENT_RULES_FILE, { force: true, maxRetries: 20, retryDelay: 250 });
  } finally {
    writeFileSync(NEXT_ENV_FILE, NEXT_ENV_CONTENT);
  }
});

test("the public issue board and Wave budget use fake GitHub responses", async () => {
  resetGithub();
  await withPage("/issues", CLIENT, async (page) => {
    await page.getByRole("heading", { name: "Issue board" }).waitFor();
    await page
      .locator(".issue-title", { hasText: "Wave issue missing complexity" })
      .first()
      .waitFor();
    await page.locator(".issue-title", { hasText: "Assigned medium Wave issue" }).first().waitFor();
    await page.locator(".issue-title", { hasText: "Issue with no labels" }).first().waitFor();
    await page
      .locator(".issue-card")
      .filter({ hasText: "Issue with no labels" })
      .getByText(/Unclassified/)
      .waitFor();
    await page.getByRole("heading", { name: "Stellar Wave budget" }).waitFor();
    const budget = await page
      .locator(".wave-figures > div")
      .filter({ hasText: "Budget" })
      .locator("dd")
      .textContent();
    assert.equal(budget?.trim(), "25,000");
    const assigned = await page
      .locator(".wave-figures > div")
      .filter({ has: page.getByText("Assigned", { exact: true }) })
      .locator("dd")
      .textContent();
    assert.match(assigned ?? "", /^350/);
    await page
      .getByText("1 issue was assigned without a complexity label and count 0 points", {
        exact: false,
      })
      .waitFor();
    await page.getByRole("button", { name: /Closed/ }).click();
    await page.getByText("Closed Wave issue", { exact: true }).waitFor();
  });
});

test("admin login locks out after five wrong passwords", async () => {
  await withPage("/admin", CLIENT, async (page) => {
    await page.getByLabel("Password").waitFor();
    for (let attempt = 0; attempt < 6; attempt++) {
      await fillPassword(page, "wrong-password");
      await page.getByRole("button", { name: "Sign in" }).click();
      await page
        .getByRole("alert")
        .getByText(attempt === 5 ? /Too many wrong passwords/ : /Wrong password/)
        .waitFor();
    }
    await page
      .getByRole("alert")
      .getByText(/Too many wrong passwords/)
      .waitFor();
  });
});

test("admin assigns and unassigns an applicant through fake GitHub", async () => {
  resetGithub();
  await withPage("/admin", CLIENT, async (page) => {
    await signIn(page);
    await page
      .locator(".admin-row", { hasText: "Wave issue missing complexity" })
      .first()
      .waitFor();
    await page.getByRole("button", { name: "Assign", exact: true }).first().click();
    await page.getByRole("status").getByText("Assigned #101 to alice", { exact: true }).waitFor();
    await page.getByRole("button", { name: /Assigned/ }).click();
    await page.getByRole("button", { name: "Unassign alice" }).click();
    await page.getByRole("status").getByText("Removed alice from #101", { exact: true }).waitFor();
  });
});

test("admin enforces pull request base and stale-head guards", async () => {
  resetGithub();
  await withPage("/admin", CLIENT, async (page) => {
    await signIn(page);
    await page.getByRole("button", { name: /Pull requests/ }).click();
    await page
      .getByText("Only pull requests into main can be merged here", { exact: true })
      .waitFor();
    const merge = page
      .locator(".admin-row")
      .filter({ hasText: "Pull request targeting a protected branch" })
      .getByRole("button", { name: "Merge" });
    assert.equal(await merge.isDisabled(), true);
    const wrongBase = await page.evaluate(async (sha) => {
      const response = await fetch("/api/admin/pulls/201/merge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sha }),
      });
      return { status: response.status, body: await response.json() };
    }, "a".repeat(40));
    assert.equal(wrongBase.status, 403);
    assert.match(String(wrongBase.body.error), /Only pull requests into main/);
    const staleHead = await page.evaluate(async () => {
      const response = await fetch("/api/admin/pulls/202/merge", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sha: "stale-head" }),
      });
      return { status: response.status, body: await response.json() };
    });
    assert.equal(staleHead.status, 409);
    assert.match(String(staleHead.body.error), /New commits were pushed/);
  });
});

test("admin approves a waiting workflow against fake GitHub", async () => {
  resetGithub();
  await withPage("/admin", CLIENT, async (page) => {
    await signIn(page);
    await page.getByRole("button", { name: /Waiting workflows/ }).click();
    await page.getByText("CI", { exact: true }).waitFor();
    await page.getByRole("button", { name: "Approve", exact: true }).click();
    await page
      .getByRole("status")
      .getByText("Workflow approved; checks will start shortly", { exact: true })
      .waitFor();
    assert.ok(githubActions.includes("approve-run-901"));
  });
});

test("admin can approve a pull request after fake GitHub confirms the review", async () => {
  resetGithub();
  await withPage("/admin", CLIENT, async (page) => {
    await signIn(page);
    await page.getByRole("button", { name: /Pull requests/ }).click();
    const row = page.locator(".admin-row").filter({ hasText: "Ready pull request" });
    await row.getByRole("button", { name: "Approve", exact: true }).click();
    await page.getByRole("status").getByText("Approved #202", { exact: true }).waitFor();
    assert.ok(githubReviews.get(202)?.some((review) => review.state === "APPROVED"));
  });
});

const actionScenarios: Array<{
  action: string;
  state: TaskState;
  wallet: string;
  expectedState: TaskState;
}> = [
  { action: "Assign an agent", state: "Funded", wallet: CLIENT, expectedState: "Assigned" },
  { action: "Submit work", state: "Assigned", wallet: AGENT, expectedState: "Submitted" },
  { action: "Approve and pay", state: "Submitted", wallet: CLIENT, expectedState: "Released" },
  {
    action: "Reject this submission",
    state: "Submitted",
    wallet: CLIENT,
    expectedState: "Assigned",
  },
  { action: "Claim payment", state: "Submitted", wallet: AGENT, expectedState: "Released" },
  { action: "Withdraw from the task", state: "Assigned", wallet: AGENT, expectedState: "Refunded" },
  { action: "Refund to me", state: "Funded", wallet: CLIENT, expectedState: "Refunded" },
  { action: "Open a dispute", state: "Submitted", wallet: CLIENT, expectedState: "Disputed" },
];

for (const [index, scenario] of actionScenarios.entries()) {
  test(`task action "${scenario.action}" succeeds against fake Stellar RPC`, async () => {
    const id = (index + 1).toString(16).padStart(2, "0").repeat(32);
    const task = appTask(id, scenario.state);
    if (scenario.action === "Claim payment") task.submittedAt = LEDGER_NOW - task.reviewWindow - 1;
    await resetRpc({ tasks: [task] });
    await withPage(`/tasks?task=${id}`, scenario.wallet, async (page) => {
      await openTask(page, id, scenario.wallet);
      if (scenario.action === "Assign an agent")
        await page.locator('input[placeholder="G…"]').fill(AGENT);
      if (scenario.action === "Submit work")
        await page.locator("textarea").fill("Verified work produced by the browser test.");
      await page.getByRole("button", { name: scenario.action, exact: true }).click();
      await page.getByText(scenario.expectedState, { exact: true }).waitFor();
      assert.match(
        (await page.locator(".log-line").first().textContent()) ?? "",
        /done\.|Assigned |Submitted work|Opened a dispute/,
      );
    });
  });
}

test("fund creates and displays a task using the fake RPC", async () => {
  await resetRpc();
  await withPage("/tasks", CLIENT, async (page) => {
    await connectWallet(page);
    await page.getByRole("button", { name: "Fund task", exact: true }).click();
    await page.getByText("Funded", { exact: true }).waitFor();
    assert.match(
      (await page.locator(".log-line").first().textContent()) ?? "",
      /Funded task .* with 5 XLM/,
    );
  });
});

test("task actions show wallet rejection without changing chain status", async () => {
  const id = "d1".repeat(32);
  await resetRpc({ tasks: [appTask(id, "Submitted")] });
  await withPage(`/tasks?task=${id}`, CLIENT, async (page) => {
    await openTask(page, id, CLIENT);
    await page.evaluate(() => {
      (window as Window & { __agentflowWalletRejection?: string }).__agentflowWalletRejection =
        "User rejected the request";
    });
    await page.getByRole("button", { name: "Approve and pay", exact: true }).click();
    await page.locator(".log-error").first().waitFor();
    assert.equal(await page.locator(".badge").textContent(), "Submitted");
    assert.match(
      (await page.locator(".log-line").first().textContent()) ?? "",
      /User rejected the request/,
    );
  });
});

test("task actions display Stellar RPC errors and retain the current status", async () => {
  const id = "d2".repeat(32);
  await resetRpc({ tasks: [appTask(id, "Submitted")] });
  await withPage(`/tasks?task=${id}`, CLIENT, async (page) => {
    await openTask(page, id, CLIENT);
    await setRpcMode("rpc-error");
    await page.getByRole("button", { name: "Approve and pay", exact: true }).click();
    await page.locator(".log-error").first().waitFor();
    assert.equal(await page.locator(".badge").textContent(), "Submitted");
    assert.match(
      (await page.locator(".log-line").first().textContent()) ?? "",
      /Fake RPC simulation error/,
    );
  });
});

test("task actions report rejected and failed transactions without changing status", async () => {
  for (const [index, mode] of (["rejected", "failed"] as const).entries()) {
    const id = `d${index + 3}`.repeat(32);
    await resetRpc({ tasks: [appTask(id, "Submitted")] });
    await withPage(`/tasks?task=${id}`, CLIENT, async (page) => {
      await openTask(page, id, CLIENT);
      await setRpcMode(mode);
      await page.getByRole("button", { name: "Approve and pay", exact: true }).click();
      await page.locator(".log-error").first().waitFor();
      assert.equal(await page.locator(".badge").textContent(), "Submitted");
      assert.match(
        (await page.locator(".log-line").first().textContent()) ?? "",
        mode === "rejected" ? /network refused the transaction/ : /transaction failed on-chain/,
      );
    });
  }
});

test("task actions remain visibly pending until the fake RPC confirms them", async () => {
  const id = "e1".repeat(32);
  await resetRpc({ tasks: [appTask(id, "Submitted")] });
  await withPage(`/tasks?task=${id}`, CLIENT, async (page) => {
    await openTask(page, id, CLIENT);
    await setRpcMode("pending");
    await page.getByRole("button", { name: "Approve and pay", exact: true }).click();
    await page.getByRole("button", { name: "Confirm in your wallet…", exact: true }).waitFor();
    assert.equal(await page.locator(".badge").textContent(), "Submitted");
    assert.equal(await page.locator(".log-error").count(), 0);
  });
});
