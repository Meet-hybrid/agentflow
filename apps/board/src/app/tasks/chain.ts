// Talks to the escrow contract straight from the browser. Reads are
// simulations; writes are built and simulated here, signed in Freighter and
// sent to Stellar RPC. No AgentFlow server is involved.

import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  nativeToScVal,
  rpc,
  scValToNative,
  type Transaction,
  TransactionBuilder,
  type xdr,
} from "@stellar/stellar-sdk";
import { ESCROW, NETWORK_PASSPHRASE, RPC_URL } from "../network";
import { type Action, STATES, type State, type Task, toHex } from "./logic";

const testMode =
  process.env.NODE_ENV !== "production" && process.env.NEXT_PUBLIC_BOARD_TEST_MODE === "1";
const server = new rpc.Server(RPC_URL, { allowHttp: testMode });
const READ_SOURCE = "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF";

const ERRORS: Record<number, string> = {
  1: "A task with this id already exists.",
  2: "No task with this id.",
  3: "The amount must be more than 0.",
  4: "This token is not accepted by the escrow.",
  5: "The deadline must be in the future and at most 90 days away.",
  6: "The task is not in a state that allows this.",
  7: "The deadline has passed.",
  8: "The deadline has not passed yet.",
  9: "The review window is still open.",
  10: "The split must be between 0 and 10000 basis points.",
  11: "Only the client or the agent can do this.",
  12: "The agent must be a different account from the client.",
  13: "The contract configuration is invalid.",
  14: "The review window has closed.",
};

export class ChainError extends Error {}

function explain(message: string): string {
  const code = /Error\(Contract, #(\d+)\)/.exec(message)?.[1];
  if (code) return ERRORS[Number(code)] ?? `Contract error ${code}.`;
  if (/insufficient|underfunded|balance/i.test(message))
    return "Not enough XLM in this account. Use Friendbot to get testnet XLM.";
  return message.length > 300 ? `${message.slice(0, 300)}…` : message;
}

function bytes(hex: string): xdr.ScVal {
  const raw = new Uint8Array(hex.match(/../g)?.map((pair) => Number.parseInt(pair, 16)) ?? []);
  return nativeToScVal(raw, { type: "bytes" });
}

const address = (value: string) => new Address(value).toScVal();

export type Call =
  | { fn: "fund"; taskId: string; client: string; token: string; amount: bigint; deadline: number }
  | { fn: "assign"; taskId: string; payee: string }
  | { fn: "submit"; taskId: string; evidence: string }
  | { fn: "dispute"; taskId: string; by: string }
  | { fn: Exclude<Action, "assign" | "submit" | "dispute">; taskId: string };

function args(call: Call): xdr.ScVal[] {
  const id = bytes(call.taskId);
  switch (call.fn) {
    case "fund":
      return [
        id,
        address(call.client),
        address(call.token),
        nativeToScVal(call.amount, { type: "i128" }),
        nativeToScVal(BigInt(call.deadline), { type: "u64" }),
      ];
    case "assign":
      return [id, address(call.payee)];
    case "submit":
      return [id, bytes(call.evidence)];
    case "dispute":
      return [id, address(call.by)];
    default:
      return [id];
  }
}

function decode(raw: xdr.ScVal): Task {
  const t = scValToNative(raw) as Record<string, unknown>;
  const state = STATES[Number(t.state)] as State | undefined;
  if (!state) throw new ChainError(`Unknown task state ${String(t.state)}.`);
  return {
    client: String(t.client),
    token: String(t.token),
    amount: BigInt(t.amount as bigint),
    deadline: Number(t.deadline),
    arbiter: String(t.arbiter),
    reviewWindow: Number(t.review_window),
    payee: t.payee ? String(t.payee) : null,
    evidence: t.evidence ? toHex(t.evidence as Uint8Array) : null,
    submittedAt: Number(t.submitted_at),
    rejections: Number(t.rejections),
    rejectedAt: Number(t.rejected_at),
    state,
  };
}

export async function readTask(taskId: string): Promise<Task | null> {
  const tx = new TransactionBuilder(new Account(READ_SOURCE, "0"), {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(new Contract(ESCROW).call("get_task", bytes(taskId)))
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim)) {
    if (/Error\(Contract, #2\)/.test(sim.error)) return null;
    throw new ChainError(explain(sim.error));
  }
  if (!sim.result) throw new ChainError("The contract returned nothing.");
  return decode(sim.result.retval);
}

// The ledger's clock decides deadlines, not the browser's.
export async function ledgerTime(): Promise<number> {
  const latest = await server.getLatestLedger();
  const ledger = await server.getLedgers({
    startLedger: latest.sequence,
    pagination: { limit: 1 },
  });
  const closed = ledger.ledgers[0]?.ledgerCloseTime;
  return closed ? Number(closed) : Math.floor(Date.now() / 1000);
}

export type Sign = (xdr: string) => Promise<string>;

// Build, simulate, sign, send and wait. Returns the transaction hash.
export async function send(source: string, call: Call, sign: Sign): Promise<string> {
  const account = await server.getAccount(source).catch(() => {
    throw new ChainError("This account does not exist on testnet yet. Use Friendbot first.");
  });
  const built = new TransactionBuilder(account, {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(new Contract(ESCROW).call(call.fn, ...args(call)))
    .setTimeout(300)
    .build();
  let prepared: Transaction;
  try {
    prepared = (await server.prepareTransaction(built)) as Transaction;
  } catch (cause) {
    throw new ChainError(explain(cause instanceof Error ? cause.message : String(cause)));
  }
  const signed = TransactionBuilder.fromXDR(
    await sign(prepared.toXDR()),
    NETWORK_PASSPHRASE,
  ) as Transaction;
  const sent = await server.sendTransaction(signed);
  if (sent.status === "ERROR") throw new ChainError("The network refused the transaction.");
  for (let attempt = 0; attempt < 30; attempt++) {
    const result = await server.getTransaction(sent.hash);
    if (result.status === rpc.Api.GetTransactionStatus.SUCCESS) return sent.hash;
    if (result.status === rpc.Api.GetTransactionStatus.FAILED)
      throw new ChainError(`The transaction failed on-chain (${sent.hash}).`);
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }
  throw new ChainError(`Not confirmed after a minute; check ${sent.hash} on the explorer.`);
}

export type Sighting = { taskId: string; event: string; client?: string; payee?: string };

const cursorLedger = (cursor: string) => Number(BigInt(cursor.split("-")[0] ?? "0") >> 32n);

// Escrow events the RPC still holds (about seven days), newest first. Each
// request scans a slice of ledgers and returns a cursor to continue from.
export async function recentEvents(maxPages = 20): Promise<Sighting[]> {
  const latest = await server.getLatestLedger();
  const filters = [{ type: "contract" as const, contractIds: [ESCROW] }];
  let request: rpc.Server.GetEventsRequest = {
    filters,
    startLedger: Math.max(1, latest.sequence - 120_000),
    limit: 200,
  };
  const found: Sighting[] = [];
  for (let page = 0; page < maxPages; page++) {
    let response: rpc.Api.GetEventsResponse;
    try {
      response = await server.getEvents(request);
    } catch (cause) {
      const oldest = /ledger range: (\d+)/.exec(String(cause))?.[1];
      if (page > 0 || !oldest) throw cause;
      request = { filters, startLedger: Number(oldest), limit: 200 };
      response = await server.getEvents(request);
    }
    for (const event of response.events) {
      const [name, id] = event.topic;
      if (!name || !id) continue;
      const data = scValToNative(event.value) as Record<string, unknown> | null;
      found.push({
        taskId: toHex(scValToNative(id) as Uint8Array),
        event: String(scValToNative(name)),
        client: data && typeof data.client === "string" ? data.client : undefined,
        payee: data && typeof data.payee === "string" ? data.payee : undefined,
      });
    }
    if (cursorLedger(response.cursor) >= response.latestLedger) break;
    request = { filters, cursor: response.cursor, limit: 200 };
  }
  return found.reverse();
}

export async function friendbot(account: string): Promise<void> {
  const response = await fetch(`https://friendbot.stellar.org?addr=${encodeURIComponent(account)}`);
  if (!response.ok && response.status !== 400)
    throw new ChainError(`Friendbot returned ${response.status}.`);
}

export async function balance(account: string, token: string): Promise<bigint | null> {
  const tx = new TransactionBuilder(new Account(READ_SOURCE, "0"), {
    fee: BASE_FEE,
    networkPassphrase: NETWORK_PASSPHRASE,
  })
    .addOperation(new Contract(token).call("balance", address(account)))
    .setTimeout(60)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim) || !sim.result) return null;
  return BigInt(scValToNative(sim.result.retval) as bigint);
}
