import {
  FeeBumpTransaction,
  type Keypair,
  type Transaction,
  TransactionBuilder,
} from "@stellar/stellar-sdk";

export interface FeeBumpResult {
  feeBumpXdr: string;
  hash: string;
  innerHash: string;
  feeStroops: string;
}

/**
 * Wraps an already-signed inner Stellar transaction in a FeeBumpTransaction
 * paid by `sponsorAddress` (or signed by `sponsorKeypair` when provided).
 */
export function buildFeeBumpXdr(opts: {
  innerSignedXdr: string;
  sponsorAddress: string;
  maxFeeStroops: string;
  networkPassphrase: string;
  sponsorKeypair?: Keypair;
}): FeeBumpResult {
  const inner = TransactionBuilder.fromXDR(opts.innerSignedXdr, opts.networkPassphrase);
  if (inner instanceof FeeBumpTransaction) {
    throw new Error("cannot wrap a transaction that is already a FeeBumpTransaction");
  }
  const innerTx = inner as Transaction;
  if (innerTx.signatures.length === 0) {
    throw new Error("inner transaction must have at least one signature before fee bumping");
  }

  const feeBump = TransactionBuilder.buildFeeBumpTransaction(
    opts.sponsorAddress,
    opts.maxFeeStroops,
    innerTx,
    opts.networkPassphrase,
  );
  if (opts.sponsorKeypair) {
    feeBump.sign(opts.sponsorKeypair);
  }

  return {
    feeBumpXdr: feeBump.toXDR(),
    hash: Buffer.from(feeBump.hash()).toString("hex"),
    innerHash: Buffer.from(innerTx.hash()).toString("hex"),
    feeStroops: feeBump.fee,
  };
}
