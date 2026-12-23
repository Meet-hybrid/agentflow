import { Asset, Keypair, Networks, Operation, TransactionBuilder } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import {
  assertSponsorBudgetAvailable,
  buildFeeBumpXdr,
  SponsorBudgetError,
} from "../src/sponsorship.ts";

describe("fee sponsorship (#232)", () => {
  it("allows transactions within budget and blocks exhausted or inactive sponsors", () => {
    expect(() =>
      assertSponsorBudgetAvailable(
        { budgetStroops: 1000n, spentStroops: 400n, active: true },
        500n,
      ),
    ).not.toThrow();

    expect(() =>
      assertSponsorBudgetAvailable(
        { budgetStroops: 1000n, spentStroops: 900n, active: true },
        200n,
      ),
    ).toThrow(SponsorBudgetError);

    expect(() =>
      assertSponsorBudgetAvailable(
        { budgetStroops: 1000n, spentStroops: 0n, active: false },
        100n,
      ),
    ).toThrow(/inactive/i);
  });

  it("builds and signs a Stellar fee-bump transaction XDR", () => {
    const agent = Keypair.random();
    const sponsor = Keypair.random();
    const account = {
      accountId: () => agent.publicKey(),
      sequenceNumber: () => "1",
      incrementSequenceNumber() {},
    };
    const inner = new TransactionBuilder(account, {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        Operation.payment({
          destination: sponsor.publicKey(),
          asset: Asset.native(),
          amount: "1",
        }),
      )
      .setTimeout(30)
      .build();
    inner.sign(agent);

    const result = buildFeeBumpXdr(inner.toXDR(), sponsor, "200", Networks.TESTNET);
    expect(result.feeBumpXdr).toBeTruthy();
    expect(result.hash).toMatch(/^[0-9a-f]{64}$/);
  });
});
