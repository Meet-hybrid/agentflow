import {
  Account,
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  Networks,
  nativeToScVal,
  StrKey,
  scValToNative,
  TransactionBuilder,
  xdr,
} from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import {
  bytes32,
  contractErrorFrom,
  createChallenge,
  decodeTask,
  decodeTasks,
  EscrowClient,
  encodeArgs,
  fromBaseUnits,
  loadSep10Account,
  MAX_TASKS_PER_LOOKUP,
  toBaseUnits,
  verifyChallenge,
  verifyChallengeWithAccountLookup,
  verifySigned,
} from "../src/index.ts";

const PASS = Networks.TESTNET;
const CONTRACT = StrKey.encodeContract(Buffer.alloc(32, 7));
const TASK = "ab".repeat(32);

// Fixed time bounds keep the hash deterministic: setTimeout() stamps the
// current second into the tx, so a fixture built at collection time and a
// rebuild later in a test hashed differently and the verifySigned tests failed.
function buildTx(source: Keypair, fn = "approve") {
  return new TransactionBuilder(new Account(source.publicKey(), "41"), {
    fee: BASE_FEE,
    networkPassphrase: PASS,
  })
    .addOperation(new Contract(CONTRACT).call(fn, bytes32(TASK)))
    .setTimebounds(0, 4_102_444_800)
    .build();
}
const hex = (b: Uint8Array) => Buffer.from(b).toString("hex");

describe("amounts", () => {
  it("round-trips 7-decimal amounts exactly", () => {
    expect(toBaseUnits("10")).toBe(100_000_000n);
    expect(toBaseUnits("0.0000001")).toBe(1n);
    expect(toBaseUnits("12.5")).toBe(125_000_000n);
    expect(fromBaseUnits(125_000_000n)).toBe("12.5");
    expect(fromBaseUnits(1n)).toBe("0.0000001");
    expect(fromBaseUnits(100_000_000n)).toBe("10");
  });

  it("rejects malformed amounts", () => {
    for (const bad of ["", "-1", "1.00000001", "1e3", "abc"]) {
      expect(() => toBaseUnits(bad), bad).toThrow();
    }
  });
});

describe("encodeArgs", () => {
  it("encodes fund arguments in contract order with exact types", () => {
    const client = Keypair.random().publicKey();
    const args = encodeArgs({
      fn: "fund",
      taskId: TASK,
      client,
      token: CONTRACT,
      amount: 123_456_789n,
      deadline: 1_800_000_000,
    });
    expect(args.map((a) => a.type)).toEqual([
      "scvBytes",
      "scvAddress",
      "scvAddress",
      "scvI128",
      "scvU64",
    ]);
    expect(hex(scValToNative(args[0] as xdr.ScVal) as Uint8Array)).toBe(TASK);
    expect(scValToNative(args[1] as xdr.ScVal)).toBe(client);
    expect(scValToNative(args[3] as xdr.ScVal)).toBe(123_456_789n);
  });

  it("encodes resolve bps as u32 and rejects malformed ids", () => {
    const [, bps] = encodeArgs({ fn: "resolve", taskId: TASK, payeeBps: 2500 });
    expect(bps?.type).toBe("scvU32");
    expect(() => encodeArgs({ fn: "approve", taskId: "AB".repeat(32) })).toThrow();
    expect(() => encodeArgs({ fn: "approve", taskId: "ab" })).toThrow();
  });
});

describe("decodeTask", () => {
  it("decodes the contract's Task struct", () => {
    const payee = Keypair.random().publicKey();
    const raw = nativeToScVal({
      amount: nativeToScVal(5_000_000n, { type: "i128" }),
      arbiter: new Address(payee).toScVal(),
      client: new Address(payee).toScVal(),
      deadline: nativeToScVal(1_800_000_000n, { type: "u64" }),
      evidence: xdr.ScVal.scvVoid(),
      payee: new Address(payee).toScVal(),
      rejected_at: nativeToScVal(0n, { type: "u64" }),
      rejections: nativeToScVal(1, { type: "u32" }),
      review_window: nativeToScVal(3600n, { type: "u64" }),
      state: nativeToScVal(2, { type: "u32" }),
      submitted_at: nativeToScVal(1_700_000_000n, { type: "u64" }),
      token: new Address(CONTRACT).toScVal(),
    });
    expect(decodeTask(raw)).toEqual({
      state: "Submitted",
      payee,
      rejections: 1,
      submittedAt: 1_700_000_000,
      deadline: 1_800_000_000,
      reviewWindow: 3600,
      amount: 5_000_000n,
    });
  });
});

describe("batch task lookup", () => {
  it("decodes tasks and absent entries in order", async () => {
    const task = nativeToScVal({
      amount: nativeToScVal(5n, { type: "i128" }),
      payee: xdr.ScVal.scvVoid(),
      rejections: nativeToScVal(0, { type: "u32" }),
      review_window: nativeToScVal(3600n, { type: "u64" }),
      state: nativeToScVal(0, { type: "u32" }),
      submitted_at: nativeToScVal(0n, { type: "u64" }),
      deadline: nativeToScVal(123n, { type: "u64" }),
    });
    const raw = xdr.ScVal.scvVec([task, xdr.ScVal.scvVoid(), task]);
    const client = new EscrowClient({
      rpcUrl: "http://localhost:8000",
      networkPassphrase: PASS,
      contractId: CONTRACT,
    });
    const view = vi.spyOn(client, "view").mockResolvedValue(raw);
    const result = await client.getTasks([TASK, "cd".repeat(32), TASK]);
    expect(result).toEqual([decodeTask(task), null, decodeTask(task)]);
    expect(view).toHaveBeenCalledWith("get_tasks", [
      xdr.ScVal.scvVec([bytes32(TASK), bytes32("cd".repeat(32)), bytes32(TASK)]),
    ]);
    expect(() => decodeTasks(raw, 2)).toThrow(/length/);
    expect(() => decodeTasks(xdr.ScVal.scvVoid(), 0)).toThrow(/vector/);
    await expect(client.getTasks(Array(MAX_TASKS_PER_LOOKUP + 1).fill(TASK))).rejects.toThrow(
      /at most/,
    );
    expect(view).toHaveBeenCalledTimes(1);
  });
});

describe("contractErrorFrom", () => {
  it("maps contract error codes from simulation messages", () => {
    expect(contractErrorFrom("HostError: Error(Contract, #6)\n...")).toBe("InvalidState");
    expect(contractErrorFrom("HostError: Error(Contract, #99)")).toBe("Contract#99");
    expect(contractErrorFrom("HostError: Error(Auth, InvalidAction)")).toBeNull();
  });
});

describe("verifySigned", () => {
  const signer = Keypair.random();
  const tx = buildTx(signer);
  const hash = hex(tx.hash());

  it("accepts the prepared transaction signed by the expected account", () => {
    tx.sign(signer);
    const ok = verifySigned(tx.toXdr(), { hash, signer: signer.publicKey() }, PASS);
    expect(hex(ok.hash())).toBe(hash);
  });

  it("rejects a different transaction even if properly signed", () => {
    const other = buildTx(signer, "refund");
    other.sign(signer);
    expect(() => verifySigned(other.toXdr(), { hash, signer: signer.publicKey() }, PASS)).toThrow(
      /does not match/,
    );
  });

  it("rejects a signature from the wrong account", () => {
    const wrong = buildTx(signer);
    wrong.sign(Keypair.random());
    expect(() => verifySigned(wrong.toXdr(), { hash, signer: signer.publicKey() }, PASS)).toThrow(
      /not signed/,
    );
  });

  it("rejects an unsigned transaction and garbage input", () => {
    const unsigned = buildTx(signer);
    expect(() =>
      verifySigned(unsigned.toXdr(), { hash, signer: signer.publicKey() }, PASS),
    ).toThrow(/not signed/);
    expect(() => verifySigned("not-xdr", { hash, signer: signer.publicKey() }, PASS)).toThrow(
      /invalid transaction/,
    );
  });

  it("rejects a transaction for another network", () => {
    tx.sign(signer);
    expect(() =>
      verifySigned(tx.toXdr(), { hash, signer: signer.publicKey() }, Networks.PUBLIC),
    ).toThrow();
  });
});

describe("SEP-10", () => {
  const server = Keypair.random();
  const config = {
    serverSecret: server.secret(),
    homeDomain: "agentflow.local",
    webAuthDomain: "agentflow.local",
    networkPassphrase: PASS,
  };

  it("authenticates the account that signed the challenge", () => {
    const user = Keypair.random();
    const challenge = TransactionBuilder.fromXDR(createChallenge(config, user.publicKey()), PASS);
    challenge.sign(user);
    expect(verifyChallenge(config, challenge.toXdr())).toBe(user.publicKey());
  });

  it("rejects a challenge signed by someone else", () => {
    const user = Keypair.random();
    const challenge = TransactionBuilder.fromXDR(createChallenge(config, user.publicKey()), PASS);
    challenge.sign(Keypair.random());
    expect(() => verifyChallenge(config, challenge.toXdr())).toThrow();
  });

  it("rejects a challenge issued by another server", () => {
    const user = Keypair.random();
    const forged = createChallenge(
      { ...config, serverSecret: Keypair.random().secret() },
      user.publicKey(),
    );
    const tx = TransactionBuilder.fromXDR(forged, PASS);
    tx.sign(user);
    expect(() => verifyChallenge(config, tx.toXdr())).toThrow();
  });

  it("verifies multisig challenges against signer weights and the medium threshold", () => {
    const account = Keypair.random();
    const signerA = Keypair.random();
    const signerB = Keypair.random();
    const multisig = {
      threshold: 3,
      signers: [
        { key: account.publicKey(), weight: 1, type: "ed25519_public_key" },
        { key: signerA.publicKey(), weight: 1, type: "ed25519_public_key" },
        { key: signerB.publicKey(), weight: 2, type: "ed25519_public_key" },
      ],
    };
    const challenge = TransactionBuilder.fromXDR(
      createChallenge(config, account.publicKey()),
      PASS,
    );
    challenge.sign(signerA);
    expect(() => verifyChallenge(config, challenge.toXdr(), multisig)).toThrow(/threshold/);
    challenge.sign(signerB);
    expect(verifyChallenge(config, challenge.toXdr(), multisig)).toBe(account.publicKey());
  });

  it("loads account signers and threshold through the configured account lookup", async () => {
    const account = Keypair.random();
    const signer = Keypair.random();
    const loaderConfig = {
      ...config,
      loadAccount: async (id: string) =>
        id === account.publicKey()
          ? {
              threshold: 2,
              signers: [{ key: signer.publicKey(), weight: 2, type: "ed25519_public_key" }],
            }
          : null,
    };
    const challenge = TransactionBuilder.fromXDR(
      createChallenge(config, account.publicKey()),
      PASS,
    );
    challenge.sign(signer);
    await expect(verifyChallengeWithAccountLookup(loaderConfig, challenge.toXdr())).resolves.toBe(
      account.publicKey(),
    );
  });

  it("parses Horizon account thresholds and signers, treating 404 as unknown", async () => {
    const account = Keypair.random();
    const signer = Keypair.random();
    const record = (medThreshold: number, signers: unknown[]) => ({
      account_id: account.publicKey(),
      thresholds: { low_threshold: 0, med_threshold: medThreshold, high_threshold: 0 },
      signers,
    });
    const fetcher = vi.fn(async (url: string | URL | Request) => {
      if (String(url).endsWith(account.publicKey())) {
        return new Response(
          JSON.stringify(
            record(2, [{ key: signer.publicKey(), weight: 2, type: "ed25519_public_key" }]),
          ),
          { status: 200 },
        );
      }
      return new Response("{}", { status: 404 });
    });
    vi.stubGlobal("fetch", fetcher);
    try {
      const loaded = await loadSep10Account("https://horizon.example.test", account.publicKey());
      expect(loaded).toEqual({
        threshold: 2,
        signers: [
          { key: signer.publicKey(), weight: 2, type: "ed25519_public_key" },
          { key: account.publicKey(), weight: 1, type: "ed25519_public_key" },
        ],
      });
      await expect(
        loadSep10Account("https://horizon.example.test", Keypair.random().publicKey()),
      ).resolves.toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("inspectEscrowTx", () => {
  const signer = Keypair.random();
  const expected = {
    contractId: CONTRACT,
    fn: "approve",
    taskId: TASK,
    source: signer.publicKey(),
    maxFee: 10_000_000n,
    args: [TASK],
  };

  it("decodes the invocation and accepts the expected call", async () => {
    const { assertEscrowTx, inspectEscrowTx } = await import("../src/index.ts");
    const inv = inspectEscrowTx(buildTx(signer).toXdr(), PASS);
    expect(inv).toMatchObject({
      source: signer.publicKey(),
      contractId: CONTRACT,
      fn: "approve",
      args: [TASK],
    });
    expect(() => assertEscrowTx(inv, expected)).not.toThrow();
  });

  it("refuses another function, task, contract, source or an excessive fee", async () => {
    const { assertEscrowTx, inspectEscrowTx } = await import("../src/index.ts");
    const inv = inspectEscrowTx(buildTx(signer).toXdr(), PASS);
    expect(() => assertEscrowTx(inv, { ...expected, fn: "submit" })).toThrow(/function/);
    expect(() => assertEscrowTx(inv, { ...expected, taskId: "cd".repeat(32) })).toThrow(/task id/);
    expect(() =>
      assertEscrowTx(inv, { ...expected, contractId: StrKey.encodeContract(Buffer.alloc(32, 8)) }),
    ).toThrow(/escrow/);
    expect(() =>
      assertEscrowTx(inv, { ...expected, source: Keypair.random().publicKey() }),
    ).toThrow(/source/);
    expect(() => assertEscrowTx(inv, { ...expected, maxFee: 1n })).toThrow(/fee/);
  });

  it("refuses a transaction with extra operations", async () => {
    const { inspectEscrowTx } = await import("../src/index.ts");
    const tx = new TransactionBuilder(new Account(signer.publicKey(), "1"), {
      fee: BASE_FEE,
      networkPassphrase: PASS,
    })
      .addOperation(new Contract(CONTRACT).call("approve", bytes32(TASK)))
      .addOperation(new Contract(CONTRACT).call("refund", bytes32(TASK)))
      .setTimeout(300)
      .build();
    expect(() => inspectEscrowTx(tx.toXdr(), PASS)).toThrow(/1 operation/);
  });

  it("refuses decoded calls whose complete argument list differs from expectations", async () => {
    const { assertEscrowTx, inspectEscrowTx } = await import("../src/index.ts");
    const invocation = inspectEscrowTx(buildTx(signer).toXdr(), PASS);
    expect(() => assertEscrowTx(invocation, { ...expected, args: ["cd".repeat(32)] })).toThrow(
      /argument 1 does not match/,
    );
    expect(() => assertEscrowTx(invocation, { ...expected, args: [TASK, "unexpected"] })).toThrow(
      /argument count/,
    );
  });
});
