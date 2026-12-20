import * as fs from "node:fs";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  Account,
  Address,
  Contract,
  Keypair,
  Networks,
  nativeToScVal,
  Operation,
  StrKey,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { expect, it, vi } from "vitest";
import {
  assertEscrowTx,
  bytes32,
  createChallenge,
  type EscrowCall,
  encodeArgs,
  inspectEscrowTx,
  resolveSecret,
  verifyChallenge,
  verifySigned,
} from "../src/index.ts";

vi.mock("node:fs", async (original) => {
  const actual = await original<typeof fs>();
  return { ...actual, statSync: vi.fn(actual.statSync) };
});

const network = Networks.TESTNET;
const user = Keypair.random();
const source = user.publicKey();
const contractId = StrKey.encodeContract(Buffer.alloc(32, 1));
const taskId = "ab".repeat(32);
const expected = { contractId, taskId, source, fn: "approve", maxFee: 500n };
const approve = new Contract(contractId).call("approve", bytes32(taskId));
function build(op = approve, fee = "500", extra = false) {
  const builder = new TransactionBuilder(new Account(source, "1"), {
    fee,
    networkPassphrase: network,
  }).addOperation(op);
  if (extra) builder.addOperation(approve);
  return builder.setTimebounds(0, 4102444800).build();
}
it("rejects a fee bump at both boundaries", () => {
  const inner = build();
  inner.sign(user);
  const bump = TransactionBuilder.buildFeeBumpTransaction(source, "600", inner, network);
  bump.sign(user);
  expect(() =>
    verifySigned(
      bump.toXdr(),
      { hash: Buffer.from(bump.hash()).toString("hex"), signer: source },
      network,
    ),
  ).toThrow(/fee-bump/);
  expect(() => inspectEscrowTx(bump.toXdr(), network)).toThrow(/fee-bump/);
});
it("allows the fee cap exactly", () => {
  const check = (fee: string) =>
    assertEscrowTx(inspectEscrowTx(build(approve, fee).toXdr(), network), expected);
  expect(() => check("500")).not.toThrow();
  expect(() => check("501")).toThrow(/fee/);
});
const contract = new Contract(contractId);
const validCalls: EscrowCall[] = [
  { fn: "fund", taskId, client: source, token: contractId, amount: 100n, deadline: 4102444800 },
  { fn: "assign", taskId, payee: source },
  { fn: "submit", taskId, evidence: "cd".repeat(32) },
  { fn: "dispute", taskId, by: source },
  { fn: "resolve", taskId, payeeBps: 5000 },
  { fn: "reject", taskId },
  { fn: "approve", taskId },
  { fn: "claim", taskId },
  { fn: "abandon", taskId },
  { fn: "refund", taskId },
];
it.each(validCalls)("accepts the SDK encoding for $fn", (call) => {
  const tx = build(contract.call(call.fn, ...encodeArgs(call)));
  const invocation = inspectEscrowTx(tx.toXdr(), network);
  assertEscrowTx(invocation, { ...expected, fn: call.fn });
});

it.each([
  [
    build(
      Operation.invokeContractFunction({
        contract: contractId,
        function: "approve",
        args: [bytes32(taskId)],
        source: Keypair.random().publicKey(),
      }),
    ),
    /operation source/,
  ],
  [build(Operation.uploadContractWasm({ wasm: Buffer.from("abc") })), /host function/],
  [build(approve, "500", true), /1 operation/],
  [build(contract.call("approve")), /argument count/],
  [build(contract.call("approve", bytes32(taskId), bytes32(taskId))), /argument count/],
  [build(contract.call("submit", bytes32(taskId), nativeToScVal(taskId))), /argument type/],
  [build(contract.call("approve", nativeToScVal(taskId))), /argument type/],
  [build(contract.call("approve", nativeToScVal(Buffer.alloc(31)))), /argument type/],
] as const)("rejects malformed call %#", (tx, error) => {
  expect(() => inspectEscrowTx(tx.toXdr(), network)).toThrow(error);
});
it("rejects an account in the contract address field", () => {
  const op = contract.call("approve", bytes32(taskId));
  if (
    op.body.type !== "invokeHostFunction" ||
    op.body.invokeHostFunctionOp.hostFunction.type !== "hostFunctionTypeInvokeContract"
  )
    throw Error();
  Object.assign(op.body.invokeHostFunctionOp.hostFunction.invokeContract, {
    contractAddress: new Address(source).toScAddress(),
  });
  expect(() => inspectEscrowTx(build(op).toXdr(), network)).toThrow(/contract address/);
});

const config = {
  serverSecret: Keypair.random().secret(),
  homeDomain: "app.test",
  webAuthDomain: "auth.test",
  networkPassphrase: network,
};
function signed() {
  const tx = TransactionBuilder.fromXDR(createChallenge(config, source), network);
  tx.sign(user);
  return tx;
}
it.each([
  { homeDomain: "other.test" },
  { webAuthDomain: "other.test" },
  { networkPassphrase: Networks.PUBLIC },
  { serverSecret: Keypair.random().secret() },
])("rejects mismatched SEP-10 context %#", (change) => {
  const tx = signed();
  expect(() => verifyChallenge({ ...config, ...change }, tx.toXdr())).toThrow();
});
it("rejects expired challenges", () => {
  vi.useFakeTimers();
  try {
    const tx = signed();
    vi.advanceTimersByTime(900000);
    expect(() => verifyChallenge(config, tx.toXdr())).toThrow();
  } finally {
    vi.useRealTimers();
  }
});
it("rejects changed signed data", () => {
  const tx = signed();
  const bytes = Buffer.from(tx.toXdr(), "base64");
  const offset = bytes.indexOf("auth.test");
  expect(offset).toBeGreaterThan(0);
  bytes[offset] = 98;
  expect(() =>
    verifyChallenge({ ...config, webAuthDomain: "buth.test" }, bytes.toString("base64")),
  ).toThrow();
});
it("rejects an unrelated extra signature", () => {
  const tx = signed();
  tx.sign(Keypair.random());
  expect(() => verifyChallenge(config, tx.toXdr())).toThrow();
});
it.each(["", "garbage", source.slice(1)])("rejects malformed account %#", (account) => {
  expect(() => createChallenge(config, account)).toThrow();
});
it("prefers environment and handles absent secrets", () => {
  expect(resolveSecret("KEY", { KEY: "value", KEY_FILE: "missing" })).toBe("value");
  expect(resolveSecret("KEY", {})).toBeUndefined();
});
it("loads a trimmed private file and rejects unsafe modes", () => {
  const dir = mkdtempSync(join(tmpdir(), "af-secret-"));
  try {
    const file = join(dir, "key");
    const read = () => resolveSecret("KEY", { KEY_FILE: file });
    expect(read).toThrow(/ENOENT/);
    writeFileSync(file, " value\n", { mode: 0o600 });
    if (process.platform === "win32") {
      // Windows cannot represent POSIX modes. Still exercise real file reads and trimming.
      const stats = fs.statSync(file);
      stats.mode = 0o600;
      vi.mocked(fs.statSync).mockReturnValueOnce(stats);
      expect(read()).toBe("value");
      return;
    }
    expect(read()).toBe("value");
    for (const mode of [0o640, 0o644]) {
      chmodSync(file, mode);
      expect(read).toThrow(/chmod 600/);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
