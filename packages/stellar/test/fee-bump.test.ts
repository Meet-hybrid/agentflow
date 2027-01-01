import {
  Account,
  Contract,
  Keypair,
  Networks,
  Operation,
  SorobanDataBuilder,
  StrKey,
  type Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { expect, it } from "vitest";
import { createFeeBump } from "../src/fee-bump.ts";

const network = Networks.TESTNET;

it("creates bounded sponsored envelope for a signed inner transaction", () => {
  const innerSigner = Keypair.random();
  const sponsor = Keypair.random();
  const inner = new TransactionBuilder(new Account(innerSigner.publicKey(), "1"), {
    fee: "100",
    networkPassphrase: network,
  })
    .addOperation(Operation.manageData({ name: "test", value: null }))
    .setTimeout(300)
    .build();
  inner.sign(innerSigner);

  const xdr = createFeeBump(
    inner.toXdr(),
    sponsor.secret(),
    innerSigner.publicKey(),
    network,
    100,
    10_000,
  );
  expect("innerTransaction" in TransactionBuilder.fromXDR(xdr, network)).toBe(true);
});

it("rejects unsigned inner transactions and excessive fees", () => {
  const innerSigner = Keypair.random();
  const sponsor = Keypair.random();
  const inner = new TransactionBuilder(new Account(innerSigner.publicKey(), "1"), {
    fee: "100",
    networkPassphrase: network,
  })
    .addOperation(Operation.manageData({ name: "test", value: null }))
    .setTimeout(300)
    .build();
  expect(() =>
    createFeeBump(inner.toXdr(), sponsor.secret(), innerSigner.publicKey(), network, 100, 10_000),
  ).toThrow(/not signed/);
  inner.sign(innerSigner);
  expect(() =>
    createFeeBump(
      inner.toXdr(),
      sponsor.secret(),
      innerSigner.publicKey(),
      network,
      100_001,
      100_000,
    ),
  ).toThrow(/maximum/);
});

it("counts the Soroban resource fee towards the limit and keeps the inner transaction", () => {
  const signer = Keypair.random();
  const sponsor = Keypair.random();
  const resourceFee = 950_000;
  const contract = new Contract(StrKey.encodeContract(Buffer.alloc(32, 9)));
  const inner = new TransactionBuilder(new Account(signer.publicKey(), "1"), {
    fee: "100",
    networkPassphrase: network,
  })
    .addOperation(contract.call("approve"))
    .setSorobanData(new SorobanDataBuilder().setResourceFee(resourceFee).build())
    .setTimeout(300)
    .build();
  inner.sign(signer);
  expect(Number(inner.fee)).toBe(100 + resourceFee);
  const bump = (maxFee: number) =>
    createFeeBump(inner.toXdr(), sponsor.secret(), signer.publicKey(), network, 100, maxFee);

  const outer = TransactionBuilder.fromXDR(bump(2_000_000), network);
  if (!("innerTransaction" in outer)) throw new Error("expected a fee-bump transaction");
  expect(Number(outer.fee)).toBeGreaterThan(resourceFee);
  expect(Number(outer.fee)).toBeLessThanOrEqual(2_000_000);
  expect(outer.feeSource).toBe(sponsor.publicKey());
  expect(Buffer.from((outer.innerTransaction as Transaction).hash())).toEqual(
    Buffer.from(inner.hash()),
  );
  expect(() => bump(10_000)).toThrow(/exceeds configured maximum/);
});

it("rejects another signer, the wrong network and malformed input", () => {
  const signer = Keypair.random();
  const sponsor = Keypair.random();
  const build = (passphrase: string, by: Keypair) => {
    const tx = new TransactionBuilder(new Account(signer.publicKey(), "1"), {
      fee: "100",
      networkPassphrase: passphrase,
    })
      .addOperation(Operation.manageData({ name: "test", value: null }))
      .setTimeout(300)
      .build();
    tx.sign(by);
    return tx.toXdr();
  };
  const bump = (xdr: string) =>
    createFeeBump(xdr, sponsor.secret(), signer.publicKey(), network, 100, 10_000);
  expect(() => bump(build(network, Keypair.random()))).toThrow(/not signed/);
  expect(() => bump(build(Networks.PUBLIC, signer))).toThrow(/not signed/);
  expect(() => bump("not-xdr")).toThrow(/invalid inner transaction XDR/);
});
