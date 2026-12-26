/**
 * SEP-10 web authentication: the server issues a challenge transaction, the
 * user signs it with their wallet, and the server verifies the signature.
 * The server key here only signs challenges; it never holds funds.
 *
 * Signer weights and thresholds are loaded from Horizon for multisig accounts.
 * Accounts that do not exist on the network fall back to their master key.
 */
import { Keypair, WebAuth } from "@stellar/stellar-sdk";

export interface Sep10Signer {
  key: string;
  weight: number;
  type: string;
}

export interface Sep10Account {
  /** Medium threshold, used by SEP-10 to authorize a challenge. */
  threshold: number;
  signers: Sep10Signer[];
}

export type Sep10AccountLoader = (accountId: string) => Promise<Sep10Account | null>;

export interface Sep10Config {
  serverSecret: string;
  homeDomain: string;
  webAuthDomain: string;
  networkPassphrase: string;
  timeoutSeconds?: number;
  /** Horizon base URL used to load account signers and thresholds. */
  horizonUrl?: string;
  /** Optional account lookup; overrides horizonUrl. Return null for unknown accounts. */
  loadAccount?: Sep10AccountLoader;
}

export function createChallenge(config: Sep10Config, account: string): string {
  if (!account) throw new Error("missing challenge account");
  return WebAuth.buildChallengeTx(
    Keypair.fromSecret(config.serverSecret),
    account,
    config.homeDomain,
    config.timeoutSeconds ?? 300,
    config.networkPassphrase,
    config.webAuthDomain,
  );
}

function singleKeyAccount(account: string): Sep10Account {
  return {
    threshold: 0,
    signers: [{ key: account, weight: 1, type: "ed25519_public_key" }],
  };
}

function verifyWithAccount(
  config: Sep10Config,
  serverAccount: string,
  signedXdr: string,
  clientAccountID: string,
  account: Sep10Account,
): string {
  WebAuth.verifyChallengeTxThreshold(
    signedXdr,
    serverAccount,
    config.networkPassphrase,
    account.threshold,
    account.signers,
    config.homeDomain,
    config.webAuthDomain,
  );
  return clientAccountID;
}

/**
 * Verifies a signed challenge and returns the authenticated account. When
 * `account` is omitted the account's master key is required, unless the
 * caller supplies signer data for a multisig account.
 */
export function verifyChallenge(
  config: Sep10Config,
  signedXdr: string,
  account?: Sep10Account,
): string {
  const serverAccount = Keypair.fromSecret(config.serverSecret).publicKey();
  const { clientAccountID } = WebAuth.readChallengeTx(
    signedXdr,
    serverAccount,
    config.networkPassphrase,
    config.homeDomain,
    config.webAuthDomain,
  );
  return verifyWithAccount(
    config,
    serverAccount,
    signedXdr,
    clientAccountID,
    account ?? singleKeyAccount(clientAccountID),
  );
}

function parseAccount(record: unknown, expectedAccount: string): Sep10Account {
  if (!record || typeof record !== "object") {
    throw new Error("horizon returned an invalid account record");
  }
  const value = record as Record<string, unknown>;
  const accountId = value.account_id;
  if (accountId !== undefined && accountId !== expectedAccount) {
    throw new Error("horizon returned a different account");
  }
  const thresholds = value.thresholds;
  if (!thresholds || typeof thresholds !== "object") {
    throw new Error("horizon account is missing thresholds");
  }
  const threshold = (thresholds as Record<string, unknown>).med_threshold;
  if (
    typeof threshold !== "number" ||
    !Number.isInteger(threshold) ||
    threshold < 0 ||
    threshold > 255
  ) {
    throw new Error("horizon account has an invalid medium threshold");
  }
  if (!Array.isArray(value.signers)) {
    throw new Error("horizon account is missing signers");
  }
  const signers: Sep10Signer[] = [];
  for (const entry of value.signers) {
    if (!entry || typeof entry !== "object") {
      throw new Error("horizon account has an invalid signer");
    }
    const signer = entry as Record<string, unknown>;
    if (
      typeof signer.key !== "string" ||
      typeof signer.weight !== "number" ||
      !Number.isInteger(signer.weight) ||
      signer.weight < 0 ||
      signer.weight > 255
    ) {
      throw new Error("horizon account has an invalid signer");
    }
    signers.push({
      key: signer.key,
      weight: signer.weight,
      type: typeof signer.type === "string" ? signer.type : "ed25519_public_key",
    });
  }
  // Horizon includes the master key in `signers`; tolerate older/mock records
  // that omit it by restoring its conventional starting weight.
  if (!signers.some((s) => s.key === expectedAccount)) {
    signers.push({ key: expectedAccount, weight: 1, type: "ed25519_public_key" });
  }
  return { threshold, signers };
}

/**
 * Loads an account's SEP-10 threshold and signers from Horizon. Returns null
 * when Horizon reports that the account does not exist.
 */
export async function loadSep10Account(
  horizonUrl: string,
  accountId: string,
): Promise<Sep10Account | null> {
  const url = `${horizonUrl.replace(/\/+$/, "")}/accounts/${encodeURIComponent(accountId)}`;
  const res = await fetch(url, {
    headers: { accept: "application/json" },
    signal: AbortSignal.timeout(5000),
  });
  if (res.status === 404) return null;
  if (!res.ok) {
    throw new Error(`horizon account lookup failed with status ${res.status}`);
  }
  return parseAccount(await res.json(), accountId);
}

/**
 * Verifies a signed challenge, loading account signers and threshold from the
 * configured loader or Horizon when available. Unknown accounts fall back to
 * master-key verification.
 */
export async function verifyChallengeWithAccountLookup(
  config: Sep10Config,
  signedXdr: string,
): Promise<string> {
  const serverAccount = Keypair.fromSecret(config.serverSecret).publicKey();
  const { clientAccountID } = WebAuth.readChallengeTx(
    signedXdr,
    serverAccount,
    config.networkPassphrase,
    config.homeDomain,
    config.webAuthDomain,
  );
  let account: Sep10Account | null = null;
  if (config.loadAccount) {
    account = await config.loadAccount(clientAccountID);
  } else if (config.horizonUrl) {
    account = await loadSep10Account(config.horizonUrl, clientAccountID);
  }
  return verifyWithAccount(
    config,
    serverAccount,
    signedXdr,
    clientAccountID,
    account ?? singleKeyAccount(clientAccountID),
  );
}
