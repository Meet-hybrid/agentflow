import { chmod, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair } from "@stellar/stellar-sdk";
import {
  decodePaymentSignatureHeader,
  encodePaymentRequiredHeader,
  encodePaymentResponseHeader,
} from "@x402/core/http";
import type { PaymentRequired, PaymentRequirements } from "@x402/core/types";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  fetchWithPayment,
  requireToolSpendingSecret,
  X402StellarPaymentRail,
} from "../src/payment-rail.ts";

const TASK = "00000000-0000-4000-8000-000000000001";
const NETWORK = "stellar:testnet";
const ASSET = `C${"A".repeat(55)}`;
const PAYEE = `G${"B".repeat(55)}`;
const REQUIRED: PaymentRequirements = {
  scheme: "exact",
  network: NETWORK,
  asset: ASSET,
  amount: "600000",
  payTo: PAYEE,
  maxTimeoutSeconds: 30,
  extra: { areFeesSponsored: true },
};
const PAYMENT_REQUIRED: PaymentRequired = {
  x402Version: 2,
  resource: { url: "http://127.0.0.1/tool", description: "test resource" },
  accepts: [REQUIRED],
};

let directory = "";
let server: Server | undefined;

afterEach(async () => {
  if (server) {
    await new Promise<void>((resolve, reject) =>
      server?.close((error) => (error ? reject(error) : resolve())),
    );
    server = undefined;
  }
  if (directory) {
    await rm(directory, { recursive: true, force: true });
    directory = "";
  }
});

async function newRail(
  options: {
    amount?: string;
    now?: () => number;
    onSettlement?: (event: {
      taskId: string;
      amount: string;
      asset: string;
      payee: string;
      quote: PaymentRequirements;
      settlementReference: string;
    }) => Promise<void>;
  } = {},
) {
  directory ||= await mkdtemp(join(tmpdir(), "agentflow-x402-"));
  const secret = Keypair.random().secret();
  const createPaymentPayload = vi.fn(async (x402Version: number) => ({
    x402Version,
    payload: { transaction: "signed-local-test-authorization" },
  }));
  const rail = new X402StellarPaymentRail({
    spendingSecret: secret,
    network: NETWORK,
    stateDir: directory,
    defaultCap: { asset: ASSET, amount: options.amount ?? "0.1" },
    now: options.now,
    onSettlement: options.onSettlement ?? (async () => {}),
    scheme: { createPaymentPayload },
  });
  await rail.init();
  return { rail, createPaymentPayload, secret };
}

function challenge(requirements: PaymentRequirements = REQUIRED): string {
  return encodePaymentRequiredHeader({
    ...PAYMENT_REQUIRED,
    accepts: [requirements],
  });
}

async function startLocalResourceAndFacilitator() {
  const serverRef = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString("utf8")) : {};

    if (req.url === "/verify") {
      const payload = body.paymentPayload;
      const valid =
        payload?.accepted?.amount === REQUIRED.amount &&
        payload?.payload?.transaction === "signed-local-test-authorization";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ isValid: valid }));
      return;
    }
    if (req.url === "/settle") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({ success: true, transaction: "local-facilitator-tx", network: NETWORK }),
      );
      return;
    }
    if (req.url !== "/tool") {
      res.writeHead(404).end();
      return;
    }
    const payment = req.headers["payment-signature"];
    if (typeof payment !== "string") {
      res.writeHead(402, {
        "PAYMENT-REQUIRED": challenge(),
        "content-type": "application/json",
      });
      res.end(JSON.stringify({ error: "payment required" }));
      return;
    }

    const payload = decodePaymentSignatureHeader(payment);
    const requirements = payload.accepted;
    const base = `http://127.0.0.1:${(serverRef.address() as { port: number }).port}`;
    const verify = await fetch(`${base}/verify`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        x402Version: 2,
        paymentPayload: payload,
        paymentRequirements: requirements,
      }),
    });
    const verification = await verify.json();
    if (
      typeof verification !== "object" ||
      verification === null ||
      !("isValid" in verification) ||
      verification.isValid !== true
    ) {
      res.writeHead(402, { "PAYMENT-REQUIRED": challenge() }).end();
      return;
    }
    const settle = await fetch(`${base}/settle`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        x402Version: 2,
        paymentPayload: payload,
        paymentRequirements: requirements,
      }),
    });
    const settlement = await settle.json();
    if (
      typeof settlement !== "object" ||
      settlement === null ||
      !("success" in settlement) ||
      settlement.success !== true ||
      !("transaction" in settlement) ||
      typeof settlement.transaction !== "string"
    ) {
      res.writeHead(502).end();
      return;
    }
    res.writeHead(200, {
      "content-type": "application/json",
      "PAYMENT-RESPONSE": encodePaymentResponseHeader({
        success: true,
        transaction: settlement.transaction,
        network: NETWORK,
      }),
    });
    res.end(JSON.stringify({ result: "paid data" }));
  });
  await new Promise<void>((resolve) => serverRef.listen(0, "127.0.0.1", resolve));
  server = serverRef;
  return `http://127.0.0.1:${(serverRef.address() as { port: number }).port}`;
}

describe("Stellar x402 payment rail", () => {
  it("handles a v2 402 challenge and records settlement in ledger and run event", async () => {
    const events: unknown[] = [];
    const { rail, createPaymentPayload, secret } = await newRail({
      onSettlement: async (event) => {
        events.push(event);
      },
    });
    const url = await startLocalResourceAndFacilitator();
    const response = await fetchWithPayment(rail, TASK, `${url}/tool`);

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ result: "paid data" });
    expect(createPaymentPayload).toHaveBeenCalledOnce();
    expect(events).toEqual([
      expect.objectContaining({
        taskId: TASK,
        amount: "600000",
        asset: ASSET,
        payee: PAYEE,
        settlementReference: "local-facilitator-tx",
      }),
    ]);
    const ledgerText = await readFile(join(directory, "tool-payments.json"), "utf8");
    expect(ledgerText).toContain("local-facilitator-tx");
    expect(ledgerText).not.toContain(secret);
    expect(ledgerText).not.toContain("signed-local-test-authorization");
    if (process.platform !== "win32") {
      expect((await stat(join(directory, "tool-payments.json"))).mode & 0o777).toBe(0o600);
    }
  });

  it("reserves concurrently quoted spends before signing and recovers them after restart", async () => {
    const { rail, createPaymentPayload, secret } = await newRail({ amount: "0.1" });
    const concurrentRail = new X402StellarPaymentRail({
      spendingSecret: secret,
      network: NETWORK,
      stateDir: directory,
      defaultCap: { asset: ASSET, amount: "0.1" },
      onSettlement: async () => {},
      scheme: { createPaymentPayload },
    });
    await concurrentRail.init();
    const [first, second] = await Promise.all([
      rail.quote(TASK, challenge()),
      concurrentRail.quote(TASK, challenge()),
    ]);
    const results = await Promise.allSettled([rail.pay(first), concurrentRail.pay(second)]);
    expect(results.filter((result) => result.status === "fulfilled")).toHaveLength(1);
    expect(results.filter((result) => result.status === "rejected")).toHaveLength(1);
    expect(createPaymentPayload).toHaveBeenCalledOnce();

    const replacement = new X402StellarPaymentRail({
      spendingSecret: secret,
      network: NETWORK,
      stateDir: directory,
      defaultCap: { asset: ASSET, amount: "0.1" },
      onSettlement: async () => {},
      scheme: { createPaymentPayload },
    });
    await replacement.init();
    await expect(replacement.quote(TASK, challenge())).rejects.toThrow(
      /remaining task tool spending cap/,
    );
    expect(createPaymentPayload).toHaveBeenCalledOnce();
  });

  it("refuses changed prices, wrong assets, and expired quotes before signing", async () => {
    let now = 1_000_000;
    const { rail, createPaymentPayload } = await newRail({
      now: () => now,
    });
    const quote = await rail.quote(TASK, challenge());
    const repriced = { ...REQUIRED, amount: "700000" };
    await expect(rail.pay(quote, challenge(repriced))).rejects.toThrow(/changed after quote/);

    const wrongAsset = { ...REQUIRED, asset: `C${"D".repeat(55)}` };
    await expect(rail.quote(TASK, challenge(wrongAsset))).rejects.toThrow(
      /no exact Stellar payment/,
    );

    const shortQuote = await rail.quote(TASK, challenge({ ...REQUIRED, maxTimeoutSeconds: 1 }));
    now += 1_001;
    await expect(rail.pay(shortQuote)).rejects.toThrow(/quote expired/);
    expect(createPaymentPayload).not.toHaveBeenCalled();
  });

  it("rejects a facilitator settlement for a different amount", async () => {
    const event = vi.fn(async () => {});
    const { rail } = await newRail({ onSettlement: event });
    const quote = await rail.quote(TASK, challenge());
    const payment = await rail.pay(quote);
    await expect(
      rail.settle(
        payment.id,
        encodePaymentResponseHeader({
          success: true,
          transaction: "wrong-amount-tx",
          network: NETWORK,
          amount: "1",
        }),
      ),
    ).rejects.toThrow(/different from the quoted price/);
    expect(event).not.toHaveBeenCalled();
  });

  it("replays an unreported settlement and requires a spending key", async () => {
    const { rail, secret } = await newRail({
      onSettlement: async () => {
        throw new Error("API unavailable");
      },
    });
    const quote = await rail.quote(TASK, challenge());
    const payment = await rail.pay(quote);
    await expect(
      rail.settle(
        payment.id,
        encodePaymentResponseHeader({
          success: true,
          transaction: "replayed-tx",
          network: NETWORK,
        }),
      ),
    ).rejects.toThrow("API unavailable");

    const event = vi.fn(async () => {});
    const recovered = new X402StellarPaymentRail({
      spendingSecret: secret,
      network: NETWORK,
      stateDir: directory,
      defaultCap: { asset: ASSET, amount: "0.1" },
      onSettlement: event,
      scheme: { createPaymentPayload: async (x402Version) => ({ x402Version, payload: {} }) },
    });
    await recovered.init();
    expect(event).toHaveBeenCalledOnce();
    await expect(requireToolSpendingSecret({})).rejects.toThrow(/separate tool spending key/);
  });

  it("loads a spending secret only from the secrets provider when there is one", async () => {
    const getSecret = vi.fn(async () => "provider-secret");
    const provider = { getSecret, getOptionalSecret: getSecret };
    expect(
      await requireToolSpendingSecret({ AGENT_TOOL_SPENDING_SECRET: "local-secret" }, provider),
    ).toBe("provider-secret");
    expect(getSecret).toHaveBeenCalledWith("AGENT_TOOL_SPENDING_SECRET");
  });

  it("loads a spending secret from a protected file", async () => {
    directory ||= await mkdtemp(join(tmpdir(), "agentflow-x402-secret-"));
    const path = join(directory, "spending-key");
    await writeFile(path, " test-secret \n", { mode: 0o600 });
    if (process.platform === "win32") {
      await expect(
        requireToolSpendingSecret({ AGENT_TOOL_SPENDING_SECRET_FILE: path }),
      ).rejects.toThrow(/cannot verify chmod-600 permissions/);
    } else {
      expect(await requireToolSpendingSecret({ AGENT_TOOL_SPENDING_SECRET_FILE: path })).toBe(
        "test-secret",
      );
      await chmod(path, 0o644);
      await expect(
        requireToolSpendingSecret({ AGENT_TOOL_SPENDING_SECRET_FILE: path }),
      ).rejects.toThrow(/chmod 600/);
    }
  });
});
