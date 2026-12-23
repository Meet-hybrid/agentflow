import type { Page } from "@playwright/test";
import { expect } from "@playwright/test";
import { type Keypair, TransactionBuilder } from "@stellar/stellar-sdk";
import { PASS } from "./api.ts";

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

/**
 * Replaces the Freighter extension in the test browser with a small
 * in-memory wallet that speaks Freighter's postMessage protocol. Signing runs
 * in the Playwright process so no test signer is bundled into the web app.
 */
export async function installTestWallet(
  page: Page,
  keypair: Keypair,
  options: { rejectConnection?: boolean; rejectTransaction?: number } = {},
): Promise<void> {
  let transactionCount = 0;
  await page.exposeFunction("__agentflowWalletSign", (xdr: string, networkPassphrase: string) => {
    if (networkPassphrase !== PASS) throw new Error("Unexpected fixture network");
    transactionCount++;
    if (transactionCount === options.rejectTransaction)
      throw new Error("Signature rejected in test wallet");
    const tx = TransactionBuilder.fromXDR(xdr, networkPassphrase);
    tx.sign(keypair);
    return tx.toXdr();
  });
  const address = keypair.publicKey();
  await page.addInitScript(
    ({ address, passphrase, rejectConnection }) => {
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
            if (rejectConnection) {
              reply({ apiError: { code: -1, message: "Connection rejected in test wallet" } });
              break;
            }
            reply({ publicKey: address });
            break;
          case "REQUEST_PUBLIC_KEY":
            reply({ publicKey: address });
            break;
          case "REQUEST_CONNECTION_STATUS":
            reply({ isConnected: true });
            break;
          case "REQUEST_NETWORK_DETAILS":
            reply({
              networkDetails: {
                network: "CUSTOM",
                networkName: "AgentFlow Browser E2E",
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
    { address, passphrase: PASS, rejectConnection: options.rejectConnection },
  );
}

/** Opens the app and signs in through the wallet button. */
export async function signInInBrowser(page: Page, keypair: Keypair): Promise<void> {
  await installTestWallet(page, keypair);
  await page.goto("/");
  await page.getByRole("button", { name: "Connect Freighter" }).click();
  await expect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
}
