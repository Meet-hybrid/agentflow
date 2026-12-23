import type { Page } from "@playwright/test";
import { expect } from "@playwright/test";
import { type Keypair, Networks, TransactionBuilder } from "@stellar/stellar-sdk";

interface FreighterRequest {
  source?: string;
  messageId?: number;
  type?: string;
  transactionXdr?: string;
  networkPassphrase?: string;
}

interface FreighterWindow extends Window {
  freighter?: boolean;
  __agentflowWalletSign: (xdr: string, networkPassphrase: string) => Promise<string>;
}

export interface TestWalletOptions {
  rejectTransactions?: boolean;
}

/**
 * Replaces the Freighter extension in the test browser with a small
 * in-memory wallet that speaks Freighter's postMessage protocol. Signing runs
 * in the Playwright process so no test signer is bundled into the web app.
 */
export async function installTestWallet(
  page: Page,
  keypair: Keypair,
  options: TestWalletOptions = {},
): Promise<void> {
  await page.exposeFunction("__agentflowWalletSign", (xdr: string, networkPassphrase: string) => {
    if (options.rejectTransactions) {
      throw new Error("User rejected transaction");
    }
    const tx = TransactionBuilder.fromXDR(xdr, networkPassphrase);
    tx.sign(keypair);
    return tx.toXdr();
  });
  const address = keypair.publicKey();
  await page.addInitScript(
    ({ address, passphrase }) => {
      const w = window as unknown as FreighterWindow;
      w.freighter = true;
      window.addEventListener("message", (event: MessageEvent) => {
        if (event.source !== window) return;
        const data = event.data as FreighterRequest;
        if (data?.source !== "FREIGHTER_EXTERNAL_MSG_REQUEST") return;
        const reply = (payload: Record<string, unknown>) => {
          window.postMessage(
            {
              source: "FREIGHTER_EXTERNAL_MSG_RESPONSE",
              messagedId: data.messageId,
              ...payload,
            },
            window.location.origin,
          );
        };
        switch (data.type) {
          case "REQUEST_ACCESS":
          case "REQUEST_PUBLIC_KEY":
            reply({ publicKey: address });
            break;
          case "REQUEST_CONNECTION_STATUS":
            reply({ isConnected: true });
            break;
          case "REQUEST_NETWORK_DETAILS":
            reply({
              networkDetails: {
                network: "TESTNET",
                networkName: "Test SDF Network ; September 2015",
                networkUrl: "",
                networkPassphrase: passphrase,
              },
            });
            break;
          case "SUBMIT_TRANSACTION": {
            void w
              .__agentflowWalletSign(
                data.transactionXdr ?? "",
                data.networkPassphrase ?? passphrase,
              )
              .then((signedTransaction) => reply({ signedTransaction, signerAddress: address }))
              .catch((e: unknown) =>
                reply({
                  apiError: { code: -1, message: e instanceof Error ? e.message : String(e) },
                }),
              );
            break;
          }
          default:
            reply({ apiError: { code: -1, message: `unsupported request ${String(data.type)}` } });
        }
      });
    },
    { address, passphrase: Networks.TESTNET },
  );
}

/** Opens the app and signs in through the wallet button. */
export async function signInInBrowser(
  page: Page,
  keypair: Keypair,
  options: TestWalletOptions = {},
): Promise<void> {
  await installTestWallet(page, keypair, options);
  await page.goto("/");
  await page.getByRole("button", { name: "Connect Freighter" }).click();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
}
