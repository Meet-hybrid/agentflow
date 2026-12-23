import {
  Account,
  BASE_FEE,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { call, type Harness, setup, signIn } from "./helpers.ts";

function buildSignedInnerTx(signer: Keypair): string {
  const tx = new TransactionBuilder(new Account(signer.publicKey(), "100"), {
    fee: BASE_FEE,
    networkPassphrase: Networks.TESTNET,
  })
    .addOperation(Operation.manageData({ name: "agentflow", value: "test" }))
    .setTimeout(30)
    .build();
  tx.sign(signer);
  return tx.toXDR();
}

describe("fee sponsorship", () => {
  let h: Harness;

  beforeAll(async () => {
    h = await setup();
  });

  afterAll(async () => {
    await h?.close();
  });

  it("sponsors transactions within budget, records ledger, and blocks when exhausted", async () => {
    const owner = await signIn(h);
    const sponsorKp = Keypair.random();
    const agentKp = Keypair.random();

    const created = await call(h, "POST", "/sponsors", owner, {
      sponsorAddress: sponsorKp.publicKey(),
      label: "Primary Agent Sponsor",
      budgetStroops: "3000",
      maxFeePerTxStroops: "2000",
    });
    expect(created.status).toBe(201);
    const sponsorId = created.body.id as string;
    expect(created.body.remainingStroops).toBe("3000");

    // First sponsored transaction succeeds (2000 stroops)
    const first = await call(h, "POST", `/sponsors/${sponsorId}/fee-bump`, owner, {
      innerSignedXdr: buildSignedInnerTx(agentKp),
      beneficiaryAddress: agentKp.publicKey(),
      feeStroops: "2000",
    });
    expect(first.status).toBe(200);
    expect(first.body.feeBumpXdr).toBeTruthy();
    expect(first.body.sponsor.spentStroops).toBe("2000");
    expect(first.body.sponsor.remainingStroops).toBe("1000");

    // Second transaction needing 2000 stroops exceeds remaining 1000 -> BUDGET_EXHAUSTED
    const exhausted = await call(h, "POST", `/sponsors/${sponsorId}/fee-bump`, owner, {
      innerSignedXdr: buildSignedInnerTx(agentKp),
      beneficiaryAddress: agentKp.publicKey(),
      feeStroops: "2000",
    });
    expect(exhausted.status).toBe(409);
    expect(exhausted.body.error.code).toBe("BUDGET_EXHAUSTED");

    // Accounting ledger records the successful sponsorship
    const ledger = await call(h, "GET", `/sponsors/${sponsorId}/ledger`, owner);
    expect(ledger.status).toBe(200);
    expect(ledger.body.entries).toHaveLength(1);
    expect(ledger.body.entries[0].feeStroops).toBe("2000");
    expect(ledger.body.entries[0].beneficiaryAddress).toBe(agentKp.publicKey());
  });
});
