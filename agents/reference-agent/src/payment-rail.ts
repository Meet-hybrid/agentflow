import { randomUUID } from "node:crypto";
import { chmod, mkdir, open, readFile, rename, stat, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { type SecretProvider, toBaseUnits } from "@agentflow/stellar";
import {
  decodePaymentRequiredHeader,
  decodePaymentResponseHeader,
  encodePaymentSignatureHeader,
} from "@x402/core/http";
import { isPaymentRequirements } from "@x402/core/schemas";
import type {
  Network,
  PaymentPayload,
  PaymentRequired,
  PaymentRequirements,
} from "@x402/core/types";
import { createEd25519Signer } from "@x402/stellar";
import { ExactStellarScheme } from "@x402/stellar/exact/client";
import { z } from "zod";

export interface PaymentQuote {
  id: string;
  taskId: string;
  required: PaymentRequired;
  requirements: PaymentRequirements;
  expiresAt: number;
}

export interface PaymentAuthorization {
  id: string;
  headerName: "PAYMENT-SIGNATURE";
  headerValue: string;
}

export interface ToolPaymentEvent {
  taskId: string;
  amount: string;
  asset: string;
  payee: string;
  quote: PaymentRequirements;
  settlementReference: string;
}

export interface PaymentRail {
  readonly payerAddress: string;
  quote(taskId: string, challenge: string): Promise<PaymentQuote>;
  pay(quote: PaymentQuote, latestChallenge?: string): Promise<PaymentAuthorization>;
  settle(paymentId: string, paymentResponse: string): Promise<void>;
}

const capSchema = z.strictObject({
  asset: z.string().regex(/^C[A-Z2-7]{55}$/),
  amount: z.string().regex(/^\d+(\.\d{1,7})?$/),
});
const ledgerSchema = z.strictObject({
  payments: z.array(
    z.strictObject({
      id: z.uuid(),
      taskId: z.uuid(),
      amount: z.string().regex(/^\d+$/),
      asset: z.string(),
      payee: z.string(),
      quote: z.unknown(),
      settlementReference: z.string(),
      status: z.enum(["reserved", "settled"]),
      eventRecorded: z.boolean(),
      createdAt: z.iso.datetime(),
    }),
  ),
});
type StoredPayment = z.infer<typeof ledgerSchema>["payments"][number];
type LedgerPayment = Omit<StoredPayment, "quote"> & { quote: PaymentRequirements };
type Ledger = { payments: LedgerPayment[] };

const NETWORKS = ["stellar:testnet", "stellar:pubnet"] as const;
const networkSchema = z.enum(NETWORKS);
const X402_VERSION = 2;
const PROTOCOL_SCHEME = "exact";
const MAX_QUOTE_AGE_MS = 30_000;
const LOCK_TIMEOUT_MS = 120_000;
const STALE_LOCK_MS = 30_000;
const processQueues = new Map<string, Promise<void>>();

export async function requireToolSpendingSecret(
  env: NodeJS.ProcessEnv = process.env,
  provider?: SecretProvider,
) {
  if (provider) return provider.getSecret("AGENT_TOOL_SPENDING_SECRET");
  const path = env.AGENT_TOOL_SPENDING_SECRET_FILE;
  const secret = path ? await readProtectedSecret(path) : env.AGENT_TOOL_SPENDING_SECRET?.trim();
  if (!secret) {
    throw new Error(
      "set AGENT_TOOL_SPENDING_SECRET_FILE or AGENT_TOOL_SPENDING_SECRET for the separate tool spending key",
    );
  }
  return secret;
}

async function readProtectedSecret(path: string) {
  if (process.platform === "win32") {
    throw new Error(
      "Node cannot verify chmod-600 permissions on Windows; set AGENT_TOOL_SPENDING_SECRET instead",
    );
  }
  const info = await stat(path);
  if ((info.mode & 0o077) !== 0) {
    throw new Error(`${path} must not be readable by group or others (chmod 600)`);
  }
  const secret = (await readFile(path, "utf8")).trim();
  if (!secret) throw new Error(`${path} contains an empty tool spending key`);
  return secret;
}

export class X402StellarPaymentRail implements PaymentRail {
  readonly payerAddress: string;
  private readonly scheme: Pick<ExactStellarScheme, "createPaymentPayload">;
  private readonly statePath: string;
  private ledger: Ledger = { payments: [] };
  private initialized = false;
  private readonly network: Network;
  private readonly quotes = new Map<string, PaymentQuote>();
  private readonly options: {
    spendingSecret: string;
    network: string;
    stateDir: string;
    defaultCap?: { asset: string; amount: string };
    capsPerTask?: Record<string, { asset: string; amount: string }>;
    onSettlement: (event: ToolPaymentEvent) => Promise<void>;
    now?: () => number;
    scheme?: Pick<ExactStellarScheme, "createPaymentPayload">;
  };

  constructor(options: {
    spendingSecret: string;
    network: string;
    stateDir: string;
    defaultCap?: { asset: string; amount: string };
    capsPerTask?: Record<string, { asset: string; amount: string }>;
    onSettlement: (event: ToolPaymentEvent) => Promise<void>;
    now?: () => number;
    scheme?: Pick<ExactStellarScheme, "createPaymentPayload">;
  }) {
    this.options = options;
    this.network = networkSchema.parse(options.network);
    const signer = createEd25519Signer(options.spendingSecret, this.network);
    this.payerAddress = signer.address;
    this.scheme =
      options.scheme ??
      new ExactStellarScheme(signer, {
        url: process.env.AGENT_TOOL_STELLAR_RPC_URL,
        horizonUrl: process.env.AGENT_TOOL_STELLAR_HORIZON_URL,
      });
    this.statePath = join(options.stateDir, "tool-payments.json");
    if (options.defaultCap) capSchema.parse(options.defaultCap);
    for (const cap of Object.values(options.capsPerTask ?? {})) capSchema.parse(cap);
  }

  async init() {
    await mkdir(this.options.stateDir, { recursive: true, mode: 0o700 });
    await this.locked(() => this.reloadLedger());
    this.initialized = true;
    const unreported = this.ledger.payments
      .filter((payment) => payment.status === "settled" && !payment.eventRecorded)
      .map((payment) => payment.id);
    for (const id of unreported) {
      await this.locked(async () => {
        await this.reloadLedger();
        const payment = this.ledger.payments.find((item) => item.id === id);
        if (payment?.status === "settled" && !payment.eventRecorded)
          await this.recordEvent(payment);
      });
    }
  }

  private async reloadLedger() {
    try {
      const info = await stat(this.statePath);
      if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
        throw new Error(`${this.statePath} must not be readable by group or others (chmod 600)`);
      }
      const parsed = ledgerSchema.safeParse(JSON.parse(await readFile(this.statePath, "utf8")));
      if (!parsed.success) throw new Error(`invalid tool payment ledger: ${parsed.error.message}`);
      this.ledger = {
        payments: parsed.data.payments.map(({ quote, ...payment }) => ({
          ...payment,
          quote: requirePaymentRequirements(quote),
        })),
      };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      await this.saveLedger();
    }
  }

  async quote(taskId: string, challenge: string): Promise<PaymentQuote> {
    this.assertInitialized();
    const required = decodePaymentRequiredHeader(challenge);
    if (required.x402Version !== X402_VERSION) {
      throw new Error(`x402 protocol version ${required.x402Version} is not supported; expected 2`);
    }
    const cap = this.capFor(taskId);
    const requirements = required.accepts.find(
      (item) =>
        item.scheme === PROTOCOL_SCHEME &&
        item.network === this.network &&
        item.asset === cap.asset,
    );
    if (!requirements) {
      throw new Error(`x402 challenge has no exact Stellar payment for the task's capped asset`);
    }
    assertPositiveAmount(requirements.amount);
    if (!Number.isInteger(requirements.maxTimeoutSeconds) || requirements.maxTimeoutSeconds < 1) {
      throw new Error("x402 quote has an invalid payment timeout");
    }
    if (BigInt(requirements.amount) > toBaseUnits(cap.amount)) {
      throw new Error(`x402 price exceeds the task's tool spending cap`);
    }
    if (requirements.extra?.areFeesSponsored !== true) {
      throw new Error("Stellar x402 exact payment requires sponsored fees");
    }
    const quote: PaymentQuote = {
      id: randomUUID(),
      taskId,
      required,
      requirements,
      expiresAt: this.now() + Math.min(MAX_QUOTE_AGE_MS, requirements.maxTimeoutSeconds * 1000),
    };
    await this.locked(async () => {
      await this.reloadLedger();
      await this.assertWithinCap(taskId, requirements, cap);
    });
    this.quotes.set(quote.id, structuredClone(quote));
    return quote;
  }

  async pay(quote: PaymentQuote, latestChallenge?: string): Promise<PaymentAuthorization> {
    this.assertInitialized();
    const knownQuote = this.quotes.get(quote.id);
    if (!knownQuote || JSON.stringify(knownQuote) !== JSON.stringify(quote)) {
      throw new Error("x402 quote is invalid or has already been used");
    }
    if (this.now() >= quote.expiresAt) throw new Error("x402 quote expired; request a fresh quote");
    if (latestChallenge) assertSameQuote(quote, decodePaymentRequiredHeader(latestChallenge));
    const cap = this.capFor(quote.taskId);

    return this.locked(async () => {
      await this.reloadLedger();
      await this.assertWithinCap(quote.taskId, quote.requirements, cap);
      const signed = await this.scheme.createPaymentPayload(X402_VERSION, quote.requirements);
      const payload: PaymentPayload = {
        ...signed,
        resource: quote.required.resource,
        accepted: quote.requirements,
      };
      const id = randomUUID();
      this.ledger.payments.push({
        id,
        taskId: quote.taskId,
        amount: quote.requirements.amount,
        asset: quote.requirements.asset,
        payee: quote.requirements.payTo,
        quote: quote.requirements,
        settlementReference: "",
        status: "reserved",
        eventRecorded: false,
        createdAt: new Date(this.now()).toISOString(),
      });
      await this.saveLedger();
      this.quotes.delete(quote.id);
      return {
        id,
        headerName: "PAYMENT-SIGNATURE",
        headerValue: encodePaymentSignatureHeader(payload),
      };
    });
  }

  async settle(paymentId: string, paymentResponse: string): Promise<void> {
    this.assertInitialized();
    const response = decodePaymentResponseHeader(paymentResponse);
    if (
      !response.success ||
      typeof response.transaction !== "string" ||
      !response.transaction ||
      response.network !== this.network
    ) {
      throw new Error("x402 facilitator did not confirm the expected Stellar settlement");
    }

    await this.locked(async () => {
      await this.reloadLedger();
      const payment = this.ledger.payments.find((item) => item.id === paymentId);
      if (!payment) throw new Error("x402 payment reservation not found");
      if (response.amount !== undefined && response.amount !== payment.amount) {
        throw new Error("x402 facilitator settled an amount different from the quoted price");
      }
      if (payment.status === "settled") return this.recordEvent(payment);
      payment.status = "settled";
      payment.settlementReference = response.transaction;
      await this.saveLedger();
      await this.recordEvent(payment);
    });
  }

  private async recordEvent(payment: LedgerPayment) {
    const event: ToolPaymentEvent = {
      taskId: payment.taskId,
      amount: payment.amount,
      asset: payment.asset,
      payee: payment.payee,
      quote: payment.quote,
      settlementReference: payment.settlementReference,
    };
    await this.options.onSettlement(event);
    payment.eventRecorded = true;
    await this.saveLedger();
  }

  private capFor(taskId: string) {
    const cap = this.options.capsPerTask?.[taskId] ?? this.options.defaultCap;
    if (!cap) throw new Error(`no tool spending cap configured for task ${taskId}`);
    return cap;
  }

  private async assertWithinCap(
    taskId: string,
    requirements: PaymentRequirements,
    cap: { asset: string; amount: string },
  ) {
    const limit = toBaseUnits(cap.amount);
    const spent = this.ledger.payments
      .filter((payment) => payment.taskId === taskId && payment.asset === cap.asset)
      .reduce((total, payment) => total + BigInt(payment.amount), 0n);
    if (requirements.asset !== cap.asset)
      throw new Error("x402 payment asset differs from task cap");
    if (spent + BigInt(requirements.amount) > limit) {
      throw new Error("x402 payment exceeds the remaining task tool spending cap");
    }
  }

  private async saveLedger() {
    const tmp = `${this.statePath}.${randomUUID()}.tmp`;
    await writeFile(tmp, JSON.stringify(this.ledger, null, 2), { mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, this.statePath);
  }

  private async locked<T>(fn: () => Promise<T>): Promise<T> {
    const previous = processQueues.get(this.statePath) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    processQueues.set(this.statePath, current);
    await previous;
    try {
      return await this.withFileLock(fn);
    } finally {
      release();
      if (processQueues.get(this.statePath) === current) processQueues.delete(this.statePath);
    }
  }

  private async withFileLock<T>(fn: () => Promise<T>): Promise<T> {
    const lockPath = `${this.statePath}.lock`;
    const token = randomUUID();
    const until = Date.now() + LOCK_TIMEOUT_MS;
    let handle: Awaited<ReturnType<typeof open>> | undefined;
    while (!handle) {
      try {
        handle = await open(lockPath, "wx", 0o600);
        await handle.writeFile(JSON.stringify({ pid: process.pid, token }));
      } catch (error) {
        if (handle) await handle.close();
        handle = undefined;
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        await this.removeStaleLock(lockPath);
        if (Date.now() >= until) throw new Error("timed out waiting for tool payment ledger lock");
        await delay(10);
      }
    }

    let result: T;
    try {
      result = await fn();
    } catch (error) {
      try {
        await this.releaseFileLock(handle, lockPath, token);
      } catch (releaseError) {
        throw new AggregateError(
          [error, releaseError],
          "tool payment operation failed and its ledger lock could not be released",
        );
      }
      throw error;
    }
    await this.releaseFileLock(handle, lockPath, token);
    return result;
  }

  private async releaseFileLock(
    handle: Awaited<ReturnType<typeof open>>,
    lockPath: string,
    token: string,
  ) {
    await handle.close();
    try {
      const lock = JSON.parse(await readFile(lockPath, "utf8")) as { token?: unknown };
      if (lock.token === token) await unlink(lockPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  private async removeStaleLock(lockPath: string) {
    try {
      const info = await stat(lockPath);
      let lock: { pid?: unknown };
      try {
        lock = JSON.parse(await readFile(lockPath, "utf8"));
      } catch {
        if (Date.now() - info.mtimeMs < STALE_LOCK_MS) return;
        await unlink(lockPath);
        return;
      }
      if (typeof lock.pid !== "number" || !Number.isInteger(lock.pid) || lock.pid <= 0) {
        if (Date.now() - info.mtimeMs < STALE_LOCK_MS) return;
        await unlink(lockPath);
      } else if (!isProcessAlive(lock.pid)) {
        await unlink(lockPath);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }

  private assertInitialized() {
    if (!this.initialized) throw new Error("x402 payment rail is not initialized");
  }

  private now() {
    return this.options.now?.() ?? Date.now();
  }
}

export async function fetchWithPayment(
  rail: PaymentRail,
  taskId: string,
  input: string | URL | Request,
  init?: RequestInit,
  fetcher: typeof fetch = fetch,
): Promise<Response> {
  const request = new Request(input, init);
  const first = await fetcher(request.clone());
  if (first.status !== 402) return first;

  const challenge = first.headers.get("PAYMENT-REQUIRED");
  await first.body?.cancel();
  if (!challenge) throw new Error("x402 402 response is missing PAYMENT-REQUIRED");
  const quote = await rail.quote(taskId, challenge);
  const authorization = await rail.pay(quote, challenge);
  const headers = new Headers(request.headers);
  headers.set(authorization.headerName, authorization.headerValue);
  const response = await fetcher(new Request(request, { headers }));
  if (response.status === 402) {
    const changedChallenge = response.headers.get("PAYMENT-REQUIRED");
    await response.body?.cancel();
    if (!changedChallenge) throw new Error("x402 retry returned 402 without PAYMENT-REQUIRED");
    assertSameQuote(quote, decodePaymentRequiredHeader(changedChallenge));
    throw new Error("x402 payment was not accepted; refusing to sign another payment");
  }
  if (!response.ok) throw new Error(`x402 paid request failed with HTTP ${response.status}`);
  const paymentResponse = response.headers.get("PAYMENT-RESPONSE");
  if (!paymentResponse) throw new Error("x402 paid response is missing PAYMENT-RESPONSE");
  await rail.settle(authorization.id, paymentResponse);
  return response;
}

function assertSameQuote(quote: PaymentQuote, latest: PaymentRequired) {
  const current = latest.accepts.find(
    (item) =>
      item.scheme === quote.requirements.scheme &&
      item.network === quote.requirements.network &&
      item.asset === quote.requirements.asset,
  );
  if (
    latest.x402Version !== X402_VERSION ||
    JSON.stringify(latest.resource) !== JSON.stringify(quote.required.resource) ||
    JSON.stringify(current) !== JSON.stringify(quote.requirements)
  ) {
    throw new Error("x402 price or requirements changed after quote; refusing payment");
  }
}

function assertPositiveAmount(amount: string) {
  if (!/^[1-9]\d*$/.test(amount))
    throw new Error("x402 amount must be a positive integer in base units");
}

function requirePaymentRequirements(value: unknown): PaymentRequirements {
  if (!isPaymentRequirements(value) || !("amount" in value)) {
    throw new Error("invalid v2 payment requirements in tool ledger");
  }
  return {
    ...value,
    network: networkSchema.parse(value.network),
    extra: value.extra ?? {},
  };
}

function isProcessAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH") return false;
    if (code === "EPERM") return true;
    throw error;
  }
}
