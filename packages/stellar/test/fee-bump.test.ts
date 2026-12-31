import { Account, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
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
