import {
  Account,
  BASE_FEE,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { buildFeeBumpXdr } from "../src/fee-bump.ts";

describe("buildFeeBumpXdr", () => {
  it("wraps a signed inner transaction in a FeeBumpTransaction", () => {
    const innerSigner = Keypair.random();
    const sponsor = Keypair.random();
    const dataTx = new TransactionBuilder(new Account(innerSigner.publicKey(), "100"), {
      fee: BASE_FEE,
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(Operation.manageData({ name: "ping", value: "pong" }))
      .setTimeout(30)
      .build();
    dataTx.sign(innerSigner);

    const bumped = buildFeeBumpXdr({
      innerSignedXdr: dataTx.toXDR(),
      sponsorAddress: sponsor.publicKey(),
      maxFeeStroops: "2000",
      networkPassphrase: Networks.TESTNET,
      sponsorKeypair: sponsor,
    });

    expect(bumped.innerHash).toBe(Buffer.from(dataTx.hash()).toString("hex"));
    expect(bumped.hash).not.toBe(bumped.innerHash);
    expect(Number(bumped.feeStroops)).toBeGreaterThanOrEqual(2000);
  });

  it("rejects an unsigned inner transaction", () => {
    const innerSigner = Keypair.random();
    const sponsor = Keypair.random();
    const unsigned = new TransactionBuilder(new Account(innerSigner.publicKey(), "100"), {
      fee: BASE_FEE,
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(Operation.manageData({ name: "ping", value: "pong" }))
      .setTimeout(30)
      .build();

    expect(() =>
      buildFeeBumpXdr({
        innerSignedXdr: unsigned.toXDR(),
        sponsorAddress: sponsor.publicKey(),
        maxFeeStroops: "2000",
        networkPassphrase: Networks.TESTNET,
      }),
    ).toThrow("at least one signature");
  });
});
