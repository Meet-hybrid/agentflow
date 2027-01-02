/**
 * In-memory stand-in for the escrow contract, for backend tests only.
 *
 * It mirrors the contract's state rules and builds and verifies real Stellar
 * transactions, so the API's signing checks are exercised for real. It is NOT
 * evidence of Stellar integration; that is covered by the testnet E2E script.
 */
import type { OnchainTask } from "@agentflow/shared";
import {
  type EscrowCall,
  EscrowError,
  encodeArgs,
  type PreparedTx,
  type TxOutcome,
} from "@agentflow/stellar";
import {
  Account,
  BASE_FEE,
  Contract,
  SorobanDataBuilder,
  type Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import type { ChainGateway } from "../src/services/chain.ts";

/** Minimal event record emitted by the fake chain. */
export interface FakeEvent {
  id: string;
  ledger: number;
  txHash: string;
  name: string;
  taskId: string | null;
  data: Record<string, unknown>;
}

type Mode = "include" | "fail" | "drop" | "send_error" | "try_later";

export class FakeChain implements ChainGateway {
  tasks = new Map<string, OnchainTask & { client: string }>();
  private pending = new Map<string, { source: string; call: EscrowCall }>();
  private results = new Map<string, TxOutcome>();
  private outerHashByInner = new Map<string, string>();
  private seq = new Map<string, bigint>();
  /** Transactions the network keeps ignoring until `include` is called. */
  private dropped = new Set<string>();
  /** What happens to the next transaction that is sent. */
  next: Mode = "include";
  /** Soroban resource fee, in stroops, added to prepared transactions. */
  resourceFee = 0;
  now = Math.floor(Date.now() / 1000);
  closeTime = this.now;
  sent: string[] = [];
  /**
   * Escrow events emitted by the fake contract, for indexer/reconcile tests.
   * Populated by applied calls (see `emit`) and by `recordEvent`; tests may
   * also push events directly.
   */
  emitted: FakeEvent[] = [];
  private eventSeq = 0;
  currentLedger = 100;

  private emit(txHash: string, call: EscrowCall) {
    if (call.fn !== "resolve") return;
    this.emitted.push({
      id: `fake-event-${++this.eventSeq}`,
      ledger: this.currentLedger,
      txHash,
      name: "Resolved",
      taskId: call.taskId,
      data: { payee_bps: call.payeeBps },
    });
  }

  readonly contractId: string;
  readonly passphrase: string;
  readonly reviewWindow: number;

  constructor(contractId: string, passphrase: string, reviewWindow = 3600) {
    this.contractId = contractId;
    this.passphrase = passphrase;
    this.reviewWindow = reviewWindow;
  }

  /**
   * Adds an event to the fake event log.  Call this in tests to seed the
   * event stream that `reconcile` will scan.
   */
  recordEvent(name: string, taskId: string | null, data: Record<string, unknown> = {}): void {
    this.eventSeq++;
    this.emitted.push({
      id: `${this.currentLedger}-${this.eventSeq}`,
      ledger: this.currentLedger,
      txHash: `fake-tx-${this.eventSeq}`,
      name,
      taskId,
      data,
    });
  }

  /** Implements the same interface as EscrowClient.events(). */
  async events(
    from: { startLedger: number } | { cursor: string },
    limit = 100,
  ): Promise<{
    cursor: string;
    latestLedger: number;
    oldestLedger: number;
    events: FakeEvent[];
  }> {
    let filtered: FakeEvent[];
    if ("startLedger" in from) {
      filtered = this.emitted.filter((e) => e.ledger >= from.startLedger);
    } else {
      // cursor is the id of the last event returned; return everything after it
      const idx = this.emitted.findIndex((e) => e.id === from.cursor);
      filtered = idx === -1 ? [] : this.emitted.slice(idx + 1);
    }
    const page = filtered.slice(0, limit);
    const lastId =
      page.length > 0
        ? (page[page.length - 1]?.id ?? "")
        : ((from as { cursor?: string }).cursor ?? "");
    return {
      cursor: lastId,
      latestLedger: this.currentLedger,
      oldestLedger: 1,
      events: page,
    };
  }

  async latestLedger(): Promise<number> {
    return this.currentLedger;
  }

  async prepare(source: string, call: EscrowCall): Promise<PreparedTx> {
    this.check(source, call); // simulation fails like the contract would
    const seq = this.seq.get(source) ?? 100n;
    this.seq.set(source, seq + 1n);
    const builder = new TransactionBuilder(new Account(source, seq.toString()), {
      fee: BASE_FEE,
      networkPassphrase: this.passphrase,
    })
      .addOperation(new Contract(this.contractId).call(call.fn, ...encodeArgs(call)))
      .setTimeout(300);
    if (this.resourceFee > 0) {
      builder.setSorobanData(new SorobanDataBuilder().setResourceFee(this.resourceFee).build());
    }
    const tx = builder.build();
    const hash = Buffer.from(tx.hash()).toString("hex");
    this.pending.set(hash, { source, call });
    return { xdr: tx.toXdr(), hash, source, maxTime: Number(tx.timeBounds?.maxTime) };
  }

  async readTask(id: string) {
    const t = this.tasks.get(id);
    if (!t) return null;
    const { client: _client, ...rest } = t;
    return { ...rest };
  }

  async readTasks(ids: readonly string[]) {
    return Promise.all(ids.map((id) => this.readTask(id)));
  }

  async send(signedXdr: string) {
    const tx = TransactionBuilder.fromXDR(signedXdr, this.passphrase);
    const isFeeBump = "innerTransaction" in tx;
    const inner = isFeeBump ? tx.innerTransaction : (tx as Transaction);
    const innerHash = Buffer.from(inner.hash()).toString("hex");
    const hash = Buffer.from(tx.hash()).toString("hex");
    this.outerHashByInner.set(innerHash, hash);
    this.sent.push(hash);
    if (this.results.has(hash)) return { status: "DUPLICATE" };
    const mode = this.next;
    this.next = "include";
    const entry = this.pending.get(innerHash);
    if (this.dropped.has(innerHash)) return { status: "PENDING" };
    if (mode === "send_error") {
      const outcome: TxOutcome = { status: "failed", ledger: 1, detail: "txBadSeq" };
      this.results.set(hash, outcome);
      this.results.set(innerHash, outcome);
      return { status: "ERROR", error: "txBadSeq" };
    }
    if (mode === "try_later") return { status: "TRY_AGAIN_LATER" };
    if (mode === "drop") {
      this.dropped.add(innerHash);
      return { status: "PENDING" };
    }
    if (mode === "fail" || !entry) {
      const outcome: TxOutcome = { status: "failed", ledger: 1, detail: "txFailed" };
      this.results.set(hash, outcome);
      this.results.set(innerHash, outcome);
      return { status: "PENDING" };
    }
    this.include(innerHash);
    return { status: "PENDING" };
  }

  /** Includes a previously sent or dropped transaction. */
  include(hash: string) {
    const entry = this.pending.get(hash);
    if (!entry) throw new Error("unknown tx");
    this.dropped.delete(hash);
    try {
      this.check(entry.source, entry.call);
      this.apply(entry.source, entry.call);
      this.emit(hash, entry.call);
      this.results.set(hash, { status: "success", ledger: 1 });
      const outerHash = this.outerHashByInner.get(hash);
      if (outerHash) this.results.set(outerHash, { status: "success", ledger: 1 });
    } catch {
      const outcome: TxOutcome = { status: "failed", ledger: 1, detail: "txFailed" };
      this.results.set(hash, outcome);
      const outerHash = this.outerHashByInner.get(hash);
      if (outerHash) this.results.set(outerHash, outcome);
    }
  }

  async outcome(hash: string): Promise<TxOutcome> {
    return this.results.get(hash) ?? { status: "not_found", latestLedgerCloseTime: this.closeTime };
  }

  /** A contract call made outside the API (e.g. from the Stellar CLI). */
  direct(source: string, call: EscrowCall) {
    this.check(source, call);
    this.apply(source, call);
    this.emit("direct", call);
  }

  private fail(code: string): never {
    throw new EscrowError(`escrow rejected: ${code}`, code);
  }

  private check(source: string, call: EscrowCall) {
    const t = this.tasks.get(call.taskId);
    if (call.fn === "fund") {
      if (t) this.fail("TaskExists");
      if (source !== call.client) this.fail("Auth");
      return;
    }
    if (!t) this.fail("TaskNotFound");
    const need = (state: OnchainTask["state"], who: string | null) => {
      if (t.state !== state) this.fail("InvalidState");
      if (who !== source) this.fail("Auth");
    };
    switch (call.fn) {
      case "assign":
        return need("Funded", t.client);
      case "submit":
        return need("Assigned", t.payee);
      case "reject":
      case "approve":
        return need("Submitted", t.client);
      case "claim":
        need("Submitted", t.payee);
        if (this.now < t.submittedAt + t.reviewWindow) this.fail("ReviewWindowOpen");
        return;
      case "abandon":
        if (t.state !== "Assigned" && t.state !== "Submitted") this.fail("InvalidState");
        if (source !== t.payee) this.fail("Auth");
        return;
      case "refund":
        if (source !== t.client) this.fail("Auth");
        if (t.state === "Funded") return;
        if (t.state === "Assigned" && this.now > t.deadline) return;
        return this.fail(t.state === "Assigned" ? "DeadlineNotPassed" : "InvalidState");
      case "dispute":
        if (t.state !== "Assigned" && t.state !== "Submitted") this.fail("InvalidState");
        if (call.by !== source || (source !== t.client && source !== t.payee))
          this.fail("NotParty");
        return;
      case "resolve":
        return need("Disputed", source);
      case "extend_deadline":
        if (source !== t.client) this.fail("Auth");
        if (["Released", "Refunded", "Resolved", "Disputed"].includes(t.state))
          this.fail("InvalidState");
        if (call.deadline <= t.deadline) this.fail("InvalidDeadline");
        if (call.deadline > this.now + 90 * 86_400) this.fail("InvalidDeadline");
        return;
    }
  }

  private apply(_source: string, call: EscrowCall) {
    if (call.fn === "fund") {
      this.tasks.set(call.taskId, {
        state: "Funded",
        client: call.client,
        payee: null,
        rejections: 0,
        submittedAt: 0,
        deadline: call.deadline,
        reviewWindow: this.reviewWindow,
        amount: call.amount,
      });
      return;
    }
    const t = this.tasks.get(call.taskId) as OnchainTask & { client: string };
    switch (call.fn) {
      case "assign":
        Object.assign(t, { state: "Assigned", payee: call.payee });
        break;
      case "submit":
        Object.assign(t, { state: "Submitted", submittedAt: this.now });
        break;
      case "reject":
        Object.assign(t, { state: "Assigned", rejections: t.rejections + 1, submittedAt: 0 });
        break;
      case "approve":
      case "claim":
        t.state = "Released";
        break;
      case "abandon":
        Object.assign(t, { state: "Funded", payee: null, submittedAt: 0 });
        break;
      case "refund":
        t.state = "Refunded";
        break;
      case "dispute":
        t.state = "Disputed";
        break;
      case "resolve":
        t.state = "Resolved";
        break;
      case "extend_deadline":
        t.deadline = call.deadline;
        break;
    }
  }
}
