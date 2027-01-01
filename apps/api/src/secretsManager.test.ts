import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Keypair, Networks, StrKey } from "@stellar/stellar-sdk";
import type { FastifyRequest } from "fastify";
import { expect, it, vi } from "vitest";
import { call, setup, sign, signIn } from "../test/helpers.ts";
import { loadConfigWithSecrets } from "./config.ts";
import { requireAdmin } from "./services/audit.ts";
import { previousKeys, refreshKeys, vaultReader } from "./services/secretsManager.ts";

it("requires a secrets provider in production and refuses plaintext fallback", () => {
  expect(() => vaultReader({ NODE_ENV: "production", SEP10_SERVER_SECRET: "ignored" })).toThrow(
    "Secrets provider configuration required",
  );
});
it("loads a versioned snapshot, audits without values, overlaps keys and keeps valid keys on failure", async () => {
  const dir = await mkdtemp(join(tmpdir(), "af-vault-"));
  try {
    const tokenFile = join(dir, "token");
    await writeFile(tokenFile, "test-token", { mode: 0o600 });
    const contractId = StrKey.encodeContract(Buffer.alloc(32, 7));
    const env = {
      NODE_ENV: "production",
      SECRETS_PROVIDER: "vault",
      VAULT_ADDR: "https://vault.example",
      VAULT_TOKEN_FILE: tokenFile,
      ESCROW_CONTRACT_ID: contractId,
      ARBITER_ADDRESS: Keypair.random().publicKey(),
      ASSETS: JSON.stringify([{ contractId, code: "XLM", decimals: 7 }]),
      STELLAR_NETWORK_PASSPHRASE: Networks.TESTNET,
      ADMIN_API_KEY: "ignored",
    };
    const audit = vi.fn();
    const old = Keypair.random().secret(),
      next = Keypair.random().secret();
    let version = 1;
    const vault = vaultReader(
      env,
      async (url, init) => {
        expect(init?.headers).toEqual({ "X-Vault-Token": "test-token" });
        const data = String(url).endsWith("/database")
          ? { DATABASE_URL: "postgres://localhost/db" }
          : {
              SEP10_SERVER_SECRET: version === 1 ? old : version === 2 ? next : "invalid",
              ADMIN_API_KEY: `admin-credential-${version}`,
            };
        return Response.json({ data: { metadata: { version }, data } });
      },
      audit,
    );
    if (!vault) throw new Error("expected vault");
    const config = await loadConfigWithSecrets(env, vault);
    expect(config.SEP10_SERVER_SECRET).toBe(old);
    expect(config.DATABASE_URL).toBe("postgres://localhost/db");
    version++;
    await refreshKeys(config, vault.auth);
    expect(config.SEP10_SERVER_SECRET).toBe(next);
    expect(previousKeys(config)?.SEP10_SERVER_SECRET).toBe(old);
    const access = (v: number) =>
      requireAdmin(config, {
        headers: { "x-admin-key": `admin-credential-${v}` },
      } as unknown as FastifyRequest);
    access(1);
    access(2);
    vi.spyOn(Date, "now").mockReturnValue(Date.now() + 301000);
    expect(() => access(1)).toThrow("invalid admin key");
    access(2);
    version++;
    await expect(refreshKeys(config, vault.auth)).rejects.toThrow("Vault auth unavailable");
    expect(config.SEP10_SERVER_SECRET).toBe(next);
    expect(audit).toHaveBeenCalledWith({
      provider: "vault",
      action: "rotate",
      name: "auth",
      version: 2,
    });
    expect(audit).toHaveBeenCalledWith({ provider: "vault", action: "error", name: "auth" });
    for (const secret of [old, next, "admin-credential", "test-token"])
      expect(JSON.stringify(audit.mock.calls)).not.toContain(secret);
  } finally {
    vi.restoreAllMocks();
    await rm(dir, { recursive: true, force: true });
  }
});

it("accepts an outstanding challenge across rotation and issues challenges with the new key", async () => {
  const h = await setup();
  try {
    const kp = Keypair.random();
    const challenge = await call(h, "POST", "/auth/challenge", null, { address: kp.publicKey() });
    const signed = sign(challenge.body.transaction, kp);
    const next = Keypair.random().secret();
    await refreshKeys(h.config, async () => ({ SEP10_SERVER_SECRET: next }));
    const token = await call(h, "POST", "/auth/token", null, { transaction: signed });
    expect(token.status).toBe(200);
    delete h.config.previous;
    expect((await signIn(h)).token).toBeTruthy();
  } finally {
    await h.close();
  }
});
