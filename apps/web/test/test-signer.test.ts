import { Networks, Operation, TransactionBuilder, Asset } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  getTestSignerKeypair,
  isTestSignerEnabled,
  signWithTestSigner,
} from "../src/test-signer.ts";

describe("test-only signer (#228)", () => {
  it("is disabled by default and throws in production builds", () => {
    expect(isTestSignerEnabled({ PROD: false })).toBe(false);
    expect(isTestSignerEnabled({ PROD: false, VITE_TEST_SIGNER_ENABLED: "true" })).toBe(true);
    expect(() =>
      isTestSignerEnabled({ PROD: true, VITE_TEST_SIGNER_ENABLED: "true" }),
    ).toThrow(/cannot be enabled in production/i);
  });

  it("signs transaction XDR deterministically when enabled in non-prod", () => {
    const kp = getTestSignerKeypair();
    const account = {
      accountId: () => kp.publicKey(),
      sequenceNumber: () => "1",
      incrementSequenceNumber() {},
    };
    const tx = new TransactionBuilder(account, {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        Operation.payment({
          destination: kp.publicKey(),
          asset: Asset.native(),
          amount: "1",
        }),
      )
      .setTimeout(30)
      .build();

    const signed = signWithTestSigner(tx.toXDR(), Networks.TESTNET, kp.publicKey(), {
      PROD: false,
      VITE_TEST_SIGNER_ENABLED: "true",
    });
    expect(signed).toBeTruthy();

    expect(() =>
      signWithTestSigner(tx.toXDR(), Networks.TESTNET, kp.publicKey(), { PROD: false }),
    ).toThrow(/disabled/i);
  });
});
