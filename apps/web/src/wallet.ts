/** Stellar Wallets Kit adapter. Private keys remain inside each wallet. */
import { type ModuleInterface, Networks } from "@creit.tech/stellar-wallets-kit/types";

export interface WalletAdapter {
  isConnected(): Promise<{ isConnected?: boolean; error?: { message?: string } }>;
  requestAccess(): Promise<{ address: string; error?: { message?: string } }>;
  getNetwork(): Promise<{
    network: string;
    networkPassphrase: string;
    error?: { message?: string };
  }>;
  signTransaction(
    xdr: string,
    options: { networkPassphrase: string; address: string },
  ): Promise<{ signedTxXdr: string; signerAddress?: string; error?: { message?: string } }>;
}

let walletAdapter: WalletAdapter | null = null;

export function setWalletAdapter(adapter: WalletAdapter | null): void {
  walletAdapter = adapter;
}

export class WalletError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "WalletError";
  }
}

const testMode = import.meta.env.MODE === "test";
let kitInitialized = false;
let kitPromise: ReturnType<typeof loadKit> | undefined;

function availableNetwork(passphrase: string): Networks {
  const network = Object.values(Networks).find((candidate) => candidate === passphrase);
  if (!network) throw new WalletError("This app is configured for an unsupported Stellar network.");
  return network;
}

async function loadKit() {
  const [kit, albedo, freighter, xBull] = await Promise.all([
    import("@creit.tech/stellar-wallets-kit/sdk"),
    import("@creit.tech/stellar-wallets-kit/modules/albedo"),
    import("@creit.tech/stellar-wallets-kit/modules/freighter"),
    import("@creit.tech/stellar-wallets-kit/modules/xbull"),
  ]);
  return {
    StellarWalletsKit: kit.StellarWalletsKit,
    walletModules: (): ModuleInterface[] => {
      const freighterWallet = new freighter.FreighterModule();
      freighterWallet.productName = "Freighter";
      return [freighterWallet, new xBull.xBullModule(), new albedo.AlbedoModule()];
    },
  };
}

async function configureKit(
  networkPassphrase: string,
): Promise<Awaited<ReturnType<typeof loadKit>>> {
  const network = availableNetwork(networkPassphrase);
  kitPromise ??= loadKit();
  const kit = await kitPromise;
  if (!kitInitialized) {
    kit.StellarWalletsKit.init({ modules: kit.walletModules(), network });
    kitInitialized = true;
  } else {
    kit.StellarWalletsKit.setNetwork(network);
  }
  return kit;
}

function errorText(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (typeof error === "object" && error !== null && "message" in error) {
    const message = error.message;
    if (typeof message === "string") return message;
  }
  return "Unknown wallet error";
}

function isRejected(error: unknown): boolean {
  return /reject|denied|cancel|clos(?:e|ed)|declin/i.test(errorText(error));
}

function isUnsupportedNetworkInspection(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    error.code === -3 &&
    /does not support.*getNetwork/i.test(errorText(error))
  );
}

async function assertNetwork(expected: string): Promise<void> {
  const expectedNetwork = availableNetwork(expected);
  if (testMode) {
    if (expectedNetwork !== "Test SDF Network ; September 2015") {
      throw new WalletError("The in-memory test signer only supports Stellar Testnet.");
    }
    return;
  }

  try {
    const kit = await configureKit(expectedNetwork);
    const actual = await kit.StellarWalletsKit.getNetwork();
    if (actual.networkPassphrase !== expectedNetwork) {
      throw new WalletError(
        `Your wallet is on ${actual.network}. Switch it to the network this app uses (Testnet).`,
      );
    }
  } catch (error) {
    if (isUnsupportedNetworkInspection(error)) {
      // xBull and Albedo do not expose a network query. Their Kit modules receive
      // the expected passphrase explicitly when signing, so pin that network.
      const kit = await configureKit(expectedNetwork);
      kit.StellarWalletsKit.setNetwork(expectedNetwork);
      return;
    }
    if (error instanceof WalletError) throw error;
    throw new WalletError(`Could not verify the wallet network: ${errorText(error)}`);
  }
}

function bytesMatch(left: Uint8Array, right: Uint8Array): boolean {
  return left.length === right.length && left.every((byte, index) => byte === right[index]);
}

export async function assertWalletSignature(
  signedXdr: string,
  networkPassphrase: string,
  address: string,
): Promise<void> {
  const { Keypair, TransactionBuilder } = await import("@stellar/stellar-sdk/base");
  const transaction = TransactionBuilder.fromXDR(signedXdr, networkPassphrase);
  const signer = Keypair.fromPublicKey(address);
  const signerHint = signer.signatureHint();
  const hasExpectedSignature = transaction.signatures.some(
    ({ hint, signature }) =>
      bytesMatch(hint.toBytes(), signerHint) &&
      signer.verify(transaction.hash(), signature.toBytes()),
  );

  if (!hasExpectedSignature) {
    throw new WalletError(
      `The wallet did not sign for ${address} on the configured Stellar network. Check the wallet network and try again.`,
    );
  }
}

export async function connectWallet(expectedNetwork: string): Promise<string> {
  if (walletAdapter) {
    const connected = await walletAdapter.isConnected();
    if (connected.error || !connected.isConnected) {
      throw new WalletError(
        "Freighter is not installed. Install it from freighter.app and switch it to Testnet.",
      );
    }
    const access = await walletAdapter.requestAccess();
    if (access.error) throw new WalletError(access.error.message ?? "wallet access was denied");
    const net = await walletAdapter.getNetwork();
    if (net.error) throw new WalletError(net.error.message ?? "cannot read the wallet network");
    if (net.networkPassphrase !== expectedNetwork) {
      throw new WalletError(
        `Your wallet is on ${net.network}. Switch it to the network this app uses (Testnet).`,
      );
    }
    return access.address;
  }
  if (testMode) {
    const testWallet = await import("./wallet.test-mode.ts");
    await assertNetwork(expectedNetwork);
    return testWallet.testSignerAddress();
  }

  try {
    const kit = await configureKit(expectedNetwork);
    const { address } = await kit.StellarWalletsKit.authModal();
    await assertNetwork(expectedNetwork);
    return address;
  } catch (error) {
    if (error instanceof WalletError) throw error;
    throw new WalletError(
      isRejected(error)
        ? "Wallet connection was cancelled or rejected. Choose a wallet and approve access to continue."
        : `Could not connect a wallet: ${errorText(error)}`,
    );
  }
}

export async function signXdr(
  xdr: string,
  networkPassphrase: string,
  address: string,
): Promise<string> {
  if (walletAdapter) {
    await assertNetwork(networkPassphrase);
    const res = await walletAdapter.signTransaction(xdr, { networkPassphrase, address });
    if (res.error)
      throw new WalletError(res.error.message ?? "the wallet did not sign the transaction");
    if (res.signerAddress && res.signerAddress !== address) {
      throw new WalletError(`signed with ${res.signerAddress}, expected ${address}`);
    }
    return res.signedTxXdr;
  }
  if (testMode) {
    const testWallet = await import("./wallet.test-mode.ts");
    await assertNetwork(networkPassphrase);
    if (testWallet.testSignerAddress() !== address) {
      throw new WalletError(`test signer does not match the connected address ${address}`);
    }
    return testWallet.signWithTestSigner(xdr, networkPassphrase);
  }

  try {
    const kit = await configureKit(networkPassphrase);
    await assertNetwork(networkPassphrase);
    const { address: currentAddress } = await kit.StellarWalletsKit.fetchAddress();
    if (currentAddress !== address) {
      throw new WalletError(`wallet address changed to ${currentAddress}; expected ${address}`);
    }
    const result = await kit.StellarWalletsKit.signTransaction(xdr, {
      networkPassphrase,
      address,
    });
    if (result.signerAddress && result.signerAddress !== address) {
      throw new WalletError(`signed with ${result.signerAddress}, expected ${address}`);
    }
    await assertWalletSignature(result.signedTxXdr, networkPassphrase, address);
    return result.signedTxXdr;
  } catch (error) {
    if (error instanceof WalletError) throw error;
    throw new WalletError(
      isRejected(error)
        ? "Transaction signature was rejected in your wallet. No transaction was submitted."
        : `Could not sign the transaction: ${errorText(error)}`,
    );
  }
}
