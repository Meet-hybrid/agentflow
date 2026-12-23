// @vitest-environment node
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  Account,
  Asset,
  Keypair,
  Networks,
  Operation,
  TransactionBuilder,
} from "@stellar/stellar-sdk";
import { build } from "vite";
import { describe, expect, it } from "vitest";
import { TEST_SIGNER_MARKER, testSignerAddress } from "../src/wallet.test-mode.ts";
import { assertWalletSignature, connectWallet, signXdr, WalletError } from "../src/wallet.ts";

describe("in-memory test signer", () => {
  it("signs a Testnet transaction with the ephemeral test key", async () => {
    const address = await connectWallet(Networks.TESTNET);
    const recipient = Keypair.random();
    const transaction = new TransactionBuilder(new Account(address, "1"), {
      fee: "100",
      networkPassphrase: Networks.TESTNET,
    })
      .addOperation(
        Operation.payment({
          destination: recipient.publicKey(),
          asset: Asset.native(),
          amount: "1",
        }),
      )
      .setTimeout(30)
      .build();

    const signedXdr = await signXdr(transaction.toXDR(), Networks.TESTNET, address);
    const signed = TransactionBuilder.fromXDR(signedXdr, Networks.TESTNET);

    expect(address).toBe(testSignerAddress());
    expect(signed.signatures).toHaveLength(1);
    await expect(
      assertWalletSignature(signedXdr, Networks.TESTNET, address),
    ).resolves.toBeUndefined();
    await expect(assertWalletSignature(signedXdr, Networks.PUBLIC, address)).rejects.toThrow(
      /configured Stellar network/,
    );
  });

  it("rejects a wrong network and an address that is not the test signer", async () => {
    await expect(connectWallet(Networks.PUBLIC)).rejects.toThrow(WalletError);
    await expect(signXdr("unused", Networks.TESTNET, Keypair.random().publicKey())).rejects.toThrow(
      /test signer does not match the connected address/,
    );
  });

  it("does not include test signer code in the production bundle", async () => {
    const outputDir = await mkdtemp(join(tmpdir(), "agentflow-web-production-"));
    try {
      await build({
        configFile: fileURLToPath(new URL("../vite.config.ts", import.meta.url)),
        mode: "production",
        build: { outDir: outputDir, emptyOutDir: true },
      });
      const assets = await readdir(join(outputDir, "assets"));
      const bundles = await Promise.all(
        assets
          .filter((file) => file.endsWith(".js"))
          .map((file) => readFile(join(outputDir, "assets", file), "utf8")),
      );

      expect(bundles.join("\n")).not.toContain(TEST_SIGNER_MARKER);
    } finally {
      await rm(outputDir, { recursive: true, force: true });
    }
  }, 120_000);
});
