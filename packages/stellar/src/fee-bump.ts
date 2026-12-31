import { Keypair, type Transaction, TransactionBuilder } from "@stellar/stellar-sdk";

/** Builds and signs a fee-bump envelope without network or filesystem access. */
export function createFeeBump(
  innerXdr: string,
  sponsorSecret: string,
  expectedSigner: string,
  networkPassphrase: string,
  baseFee: number,
  maxFee: number,
): string {
  if (!Number.isSafeInteger(baseFee) || baseFee <= 0 || baseFee > maxFee) {
    throw new Error("fee base exceeds configured maximum");
  }
  if (!Number.isSafeInteger(maxFee) || maxFee <= 0) {
    throw new Error("invalid configured fee maximum");
  }
  let parsed: ReturnType<typeof TransactionBuilder.fromXDR>;
  try {
    parsed = TransactionBuilder.fromXDR(innerXdr, networkPassphrase);
  } catch (e) {
    throw new Error(`invalid inner transaction XDR: ${e instanceof Error ? e.message : e}`);
  }
  if ("innerTransaction" in parsed || !("operations" in parsed)) {
    throw new Error("inner transaction must not be fee-bump");
  }
  const inner = parsed as Transaction;
  const signer = Keypair.fromPublicKey(expectedSigner);
  const hint = signer.signatureHint();
  const signed = inner.signatures.some((s) => {
    const signatureHint = s.hint.toBytes();
    return (
      signatureHint.length === hint.length &&
      signatureHint.every((value, i) => value === hint[i]) &&
      signer.verify(inner.hash(), s.signature)
    );
  });
  if (!signed) throw new Error(`inner transaction is not signed by ${expectedSigner}`);

  const sponsor = Keypair.fromSecret(sponsorSecret);
  const feeBump = TransactionBuilder.buildFeeBumpTransaction(
    sponsor.publicKey(),
    String(baseFee),
    inner,
    networkPassphrase,
  );
  if (!Number.isSafeInteger(Number(feeBump.fee)) || BigInt(feeBump.fee) > BigInt(maxFee)) {
    throw new Error("fee bump exceeds configured maximum");
  }
  feeBump.sign(sponsor);
  return feeBump.toXdr();
}
