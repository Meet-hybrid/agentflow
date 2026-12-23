import { createHash } from "node:crypto";
import { Keypair, TransactionBuilder } from "@stellar/stellar-sdk";

export interface TestSignerEnv {
  PROD?: boolean;
  VITE_TEST_SIGNER_ENABLED?: string;
  VITE_TEST_SIGNER_SEED?: string;
}

const DEFAULT_TEST_SEED = "agentflow-e2e-deterministic-test-signer";

/**
 * Returns true only in non-production builds when VITE_TEST_SIGNER_ENABLED="true".
 * Throws if someone attempts to enable the test signer in a production build.
 */
export function isTestSignerEnabled(env: TestSignerEnv): boolean {
  if (env.PROD) {
    if (env.VITE_TEST_SIGNER_ENABLED === "true") {
      throw new Error("Test-only signer cannot be enabled in production builds");
    }
    return false;
  }
  return env.VITE_TEST_SIGNER_ENABLED === "true";
}

/**
 * Derives a deterministic Stellar Keypair from a seed string for headless E2E tests.
 */
export function getTestSignerKeypair(seed: string = DEFAULT_TEST_SEED): Keypair {
  // Use simple deterministic 32-byte digest when Web/Node crypto is available.
  if (typeof createHash === "function") {
    const raw = createHash("sha256").update(seed).digest();
    return Keypair.fromRawEd25519Seed(raw);
  }
  const bytes = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    bytes[i] = seed.charCodeAt(i % seed.length) & 0xff;
  }
  return Keypair.fromRawEd25519Seed(Buffer.from(bytes));
}

export function signWithTestSigner(
  xdr: string,
  networkPassphrase: string,
  expectedAddress: string,
  env: TestSignerEnv,
): string {
  if (!isTestSignerEnabled(env)) {
    throw new Error("Test-only signer is disabled");
  }
  const kp = getTestSignerKeypair(env.VITE_TEST_SIGNER_SEED || DEFAULT_TEST_SEED);
  if (kp.publicKey() !== expectedAddress) {
    throw new Error(`Test signer address ${kp.publicKey()} does not match ${expectedAddress}`);
  }
  const tx = TransactionBuilder.fromXDR(xdr, networkPassphrase);
  tx.sign(kp);
  return tx.toXdr();
}
