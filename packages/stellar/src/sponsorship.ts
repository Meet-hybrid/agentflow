import { Keypair, Transaction, TransactionBuilder } from "@stellar/stellar-sdk";

export class SponsorBudgetError extends Error {
  override name = "SponsorBudgetError";
  readonly code: "BUDGET_EXHAUSTED" | "SPONSOR_INACTIVE" | "INVALID_FEE";
  constructor(code: SponsorBudgetError["code"], message: string) {
    super(message);
    this.code = code;
  }
}

export interface SponsorBudgetSnapshot {
  budgetStroops: bigint;
  spentStroops: bigint;
  active: boolean;
}

/**
 * Ensures a sponsor is active and has enough remaining stroops to cover `feeStroops`.
 */
export function assertSponsorBudgetAvailable(
  sponsor: SponsorBudgetSnapshot,
  feeStroops: bigint,
): void {
  if (!sponsor.active) {
    throw new SponsorBudgetError("SPONSOR_INACTIVE", "Fee sponsor is inactive");
  }
  if (feeStroops <= 0n) {
    throw new SponsorBudgetError("INVALID_FEE", "Sponsored fee must be greater than 0 stroops");
  }
  const remaining = sponsor.budgetStroops - sponsor.spentStroops;
  if (remaining < feeStroops) {
    throw new SponsorBudgetError(
      "BUDGET_EXHAUSTED",
      `Sponsor budget exhausted: remaining ${remaining.toString()} stroops, required ${feeStroops.toString()} stroops`,
    );
  }
}

/**
 * Wraps an inner Stellar transaction XDR in a fee-bump transaction signed by `sponsorKeypair`.
 */
export function buildFeeBumpXdr(
  innerTxXdr: string,
  sponsorKeypair: Keypair,
  maxFeeStroops: string | number,
  networkPassphrase: string,
): { feeBumpXdr: string; hash: string } {
  const inner = TransactionBuilder.fromXDR(innerTxXdr, networkPassphrase);
  if (!(inner instanceof Transaction)) {
    throw new SponsorBudgetError("INVALID_FEE", "Inner XDR must be a standard Transaction");
  }
  const feeBump = TransactionBuilder.buildFeeBumpTransaction(
    sponsorKeypair,
    String(maxFeeStroops),
    inner,
    networkPassphrase,
  );
  feeBump.sign(sponsorKeypair);
  return {
    feeBumpXdr: feeBump.toXDR(),
    hash: Buffer.from(feeBump.hash()).toString("hex"),
  };
}
