import { Keypair, TransactionBuilder } from "@stellar/stellar-sdk";

export const TEST_SIGNER_MARKER = "AGENTFLOW_IN_MEMORY_TEST_SIGNER";

const testKeypair = Keypair.random();

export function testSignerAddress(): string {
  return testKeypair.publicKey();
}

export function signWithTestSigner(xdr: string, networkPassphrase: string): string {
  const transaction = TransactionBuilder.fromXDR(xdr, networkPassphrase);
  transaction.sign(testKeypair);
  return transaction.toXDR();
}
