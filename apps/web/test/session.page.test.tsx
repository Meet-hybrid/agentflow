import { screen, waitFor } from "@testing-library/react";
import { expect, it } from "vitest";
import { api, button, findAlert, openApp, replyMe, wallet } from "./app.tsx";
import { apiError, FakeWallet, unsignedTransaction } from "./helpers.ts";

function replySignIn() {
  const transaction = unsignedTransaction(wallet.address);
  api.reply("GET", "/tasks", { body: { items: [], nextCursor: null } });
  api.reply("POST", "/auth/challenge", { body: { transaction } });
  api.reply("POST", "/auth/token", { body: { token: "new-token" } });
  api.reply("POST", "/auth/logout", { body: {} });
  replyMe();
  return transaction;
}

async function connect() {
  const { user } = openApp("/");
  await waitFor(() => expect(button("Connect wallet")).toBeEnabled());
  await user.click(button("Connect wallet"));
  return user;
}

function expectSignedOut() {
  expect(button("Connect wallet")).toBeEnabled();
  expect(screen.queryByRole("button", { name: "Sign out" })).not.toBeInTheDocument();
  expect(screen.queryByRole("link", { name: "Dashboard" })).not.toBeInTheDocument();
  expect(sessionStorage.getItem("agentflow.session")).toBeNull();
}

it("connects, signs the challenge once and signs in", async () => {
  const transaction = replySignIn();
  const user = await connect();

  expect(await screen.findByRole("button", { name: "Sign out" })).toBeEnabled();
  expect(screen.getByRole("link", { name: "Dashboard" })).toBeVisible();
  expect(api.sent("POST", "/auth/challenge")[0]?.body).toEqual({ address: wallet.address });
  expect(wallet.signed.map((s) => s.xdr)).toEqual([transaction]);
  expect(api.sent("POST", "/auth/token").map((call) => call.body)).toEqual([
    { transaction: wallet.signed[0]?.signedXdr },
  ]);
  expect(api.sent("GET", "/me")[0]?.headers.get("authorization")).toBe("Bearer new-token");

  await user.click(button("Sign out"));
  await waitFor(expectSignedOut);
  expect(api.sent("POST", "/auth/logout")).toHaveLength(1);
});

it.each([
  [
    "the wallet is missing",
    () => {
      wallet.connectError = { code: -1, message: "Freighter is not installed" };
    },
    /Could not connect a wallet: Freighter is not installed/,
  ],
  [
    "access is rejected",
    () => {
      wallet.connectError = { code: -1, message: "The user closed the modal." };
    },
    /cancelled or rejected/,
  ],
  [
    "the wallet is on another network",
    () => {
      wallet.networkName = "PUBLIC";
      wallet.networkPassphrase = "Public Global Stellar Network ; September 2015";
    },
    /Your wallet is on PUBLIC. Switch it/,
  ],
  [
    "the signature is rejected",
    () => {
      wallet.signError = { code: -4, message: "The user rejected this request." };
    },
    /signature was rejected in your wallet/,
  ],
  [
    "another key signs",
    () => {
      wallet.signingKey = new FakeWallet().keypair;
    },
    /The wallet did not sign for G/,
  ],
])("stays signed out when %s", async (_name, arrange, message) => {
  replySignIn();
  arrange();
  await connect();
  expect(await findAlert(message)).toBeVisible();
  expectSignedOut();
  expect(api.sent("POST", "/auth/token")).toHaveLength(0);
});

it("stays signed out when the API refuses the signed challenge", async () => {
  replySignIn();
  api.reply("POST", "/auth/token", apiError(401, "challenge expired"));
  await connect();
  expect(await findAlert("challenge expired")).toBeVisible();
  expectSignedOut();
});

it("signs out when the saved session has expired", async () => {
  api.reply("GET", "/tasks", { body: { items: [], nextCursor: null } });
  sessionStorage.setItem("agentflow.session", "old-token");
  api.reply("GET", "/me", apiError(401, "session expired"));
  openApp("/");
  await waitFor(() => expect(api.sent("GET", "/me")).toHaveLength(1));
  await waitFor(expectSignedOut);
});

it("shows an error and keeps the wallet button off when the API has no configuration", async () => {
  api.reply("GET", "/tasks", { body: { items: [], nextCursor: null } });
  api.reply("GET", "/config", apiError(503, "configuration unavailable"));
  openApp("/");
  expect(await findAlert("configuration unavailable")).toBeVisible();
  expect(button("Connect wallet")).toBeDisabled();
});
