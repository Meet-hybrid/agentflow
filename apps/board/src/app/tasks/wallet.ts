// Freighter. The private key never leaves the wallet; loaded only in the browser.
import { NETWORK_PASSPHRASE } from "../network";

export class WalletError extends Error {}

const freighter = () => import("@stellar/freighter-api");

async function assertTestnet() {
  const { getNetwork } = await freighter();
  const net = await getNetwork();
  if (net.error) throw new WalletError(net.error.message ?? "Cannot read the wallet's network.");
  if (net.networkPassphrase !== NETWORK_PASSPHRASE)
    throw new WalletError(`Your wallet is on ${net.network}. Switch Freighter to Testnet.`);
}

export async function connect(): Promise<string> {
  const { isConnected, requestAccess } = await freighter();
  const installed = await isConnected();
  if (installed.error || !installed.isConnected)
    throw new WalletError(
      "Freighter is not installed. Add it from freighter.app and switch it to Testnet.",
    );
  const access = await requestAccess();
  if (access.error) throw new WalletError(access.error.message ?? "Wallet access was denied.");
  await assertTestnet();
  return access.address;
}

export async function sign(xdr: string, address: string): Promise<string> {
  await assertTestnet();
  const { signTransaction } = await freighter();
  const result = await signTransaction(xdr, { networkPassphrase: NETWORK_PASSPHRASE, address });
  if (result.error)
    throw new WalletError(result.error.message ?? "The wallet did not sign the transaction.");
  if (result.signerAddress && result.signerAddress !== address)
    throw new WalletError(`Signed with ${result.signerAddress}, expected ${address}.`);
  return result.signedTxXdr;
}
