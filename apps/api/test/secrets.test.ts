import { createChallenge, verifyChallenge } from "@agentflow/stellar";
import { Keypair, TransactionBuilder } from "@stellar/stellar-sdk";
import { describe, expect, it, vi } from "vitest";
import { loadConfigWithSecrets } from "../src/config.ts";
import {
  AwsSecretsManagerProvider,
  createSecretsProviderFromEnv,
  GcpSecretManagerProvider,
  InMemorySecretsProvider,
  type SecretAuditEvent,
  SecretsManager,
  SecretsManagerError,
  Sep10Keyring,
  VaultSecretsProvider,
} from "../src/secrets.ts";

const NETWORK = "Test SDF Network ; September 2015";
const CONTRACT_ID = `C${"A".repeat(55)}`;
const ARBITER = Keypair.random().publicKey();

function baseEnv(overrides: Record<string, string | undefined> = {}): NodeJS.ProcessEnv {
  return {
    DATABASE_URL: "postgres://user:pass@localhost:5432/agentflow",
    ESCROW_CONTRACT_ID: CONTRACT_ID,
    ARBITER_ADDRESS: ARBITER,
    ASSETS: JSON.stringify([{ code: "XLM", contractId: CONTRACT_ID, decimals: 7 }]),
    SEP10_HOME_DOMAIN: "agentflow.local",
    ...overrides,
  };
}

describe("secrets manager integration for operator keys (#238)", () => {
  it("loads secrets from Vault KV v2, AWS Secrets Manager, and GCP Secret Manager", async () => {
    const sVault = Keypair.random().secret();
    const vaultFetch = vi.fn(async (url: string | URL | Request) => {
      expect(String(url)).toContain("/v1/secret/data/agentflow/sep10");
      return Response.json({
        data: { data: { sep10: sVault }, metadata: { version: 3 } },
      });
    }) as unknown as typeof fetch;

    const vault = new VaultSecretsProvider({
      addr: "https://vault.internal:8200",
      token: "hvs.test-token",
      fetchImpl: vaultFetch,
    });
    expect(await vault.getSecret("agentflow/sep10#sep10")).toMatchObject({
      value: sVault,
      version: "3",
      provider: "vault",
    });

    const sAws = Keypair.random().secret();
    const awsFetch = vi.fn(async () =>
      Response.json({
        SecretString: JSON.stringify({ sep10: sAws }),
        VersionId: "v-aws-9",
      }),
    ) as unknown as typeof fetch;
    const aws = new AwsSecretsManagerProvider({ region: "us-east-1", fetchImpl: awsFetch });
    expect(await aws.getSecret("prod/agentflow#sep10")).toMatchObject({
      value: sAws,
      version: "v-aws-9",
      provider: "aws",
    });

    const sGcp = Keypair.random().secret();
    const gcpFetch = vi.fn(async () =>
      Response.json({
        name: "projects/p1/secrets/sep10-key/versions/7",
        payload: { data: Buffer.from(sGcp, "utf8").toString("base64") },
      }),
    ) as unknown as typeof fetch;
    const gcp = new GcpSecretManagerProvider({
      projectId: "p1",
      accessToken: "ya29.test",
      fetchImpl: gcpFetch,
    });
    expect(await gcp.getSecret("sep10-key")).toMatchObject({
      value: sGcp,
      version: "7",
      provider: "gcp",
    });
  });

  it("refuses plain env secrets in production unless explicitly overridden", () => {
    expect(() =>
      createSecretsProviderFromEnv({ NODE_ENV: "production", SECRETS_PROVIDER: "env" }),
    ).toThrowError(expect.objectContaining({ code: "PRODUCTION_SECRETS_REQUIRED" }));

    expect(
      createSecretsProviderFromEnv({
        NODE_ENV: "production",
        SECRETS_PROVIDER: "env",
        ALLOW_ENV_SECRETS_IN_PRODUCTION: "1",
      }).kind,
    ).toBe("env");
  });

  it("enforces least-privilege allowlisting and captures secret-free audit logs", async () => {
    const secretVal = Keypair.random().secret();
    const auditEvents: SecretAuditEvent[] = [];
    const provider = new InMemorySecretsProvider({
      "operator/sep10": { value: secretVal, version: "1" },
      "other/forbidden": { value: "should-never-read", version: "1" },
    });
    const manager = new SecretsManager({
      provider,
      allowedSecrets: ["operator/sep10"],
      audit: (e) => auditEvents.push(e),
    });

    const loaded = await manager.getSecret("operator/sep10");
    expect(loaded.value).toBe(secretVal);

    await expect(manager.getSecret("other/forbidden")).rejects.toThrow(SecretsManagerError);
    expect(auditEvents.map((e) => e.action)).toEqual(["secret.loaded", "secret.access_denied"]);

    // Raw secret material must never appear in any audit log entry.
    const serialized = JSON.stringify(auditEvents);
    expect(serialized).not.toContain(secretVal);
    expect(serialized).not.toContain("should-never-read");
  });

  it("supports zero-downtime SEP-10 key rotation with grace-window verification and expiry", async () => {
    let now = 1_700_000_000_000;
    const k1 = Keypair.random();
    const k2 = Keypair.random();
    const user = Keypair.random();
    const auditEvents: SecretAuditEvent[] = [];

    const provider = new InMemorySecretsProvider(
      {
        "operator/sep10": { value: k1.secret(), version: "v1" },
        "operator/db": { value: "postgres://user:pass@localhost:5432/agentflow", version: "v1" },
      },
      { now: () => now },
    );

    const { config, secretsManager, sep10Keyring } = await loadConfigWithSecrets(
      baseEnv({
        SEP10_SERVER_SECRET_REF: "operator/sep10",
        DATABASE_URL_SECRET_REF: "operator/db",
      }),
      {
        provider,
        audit: (e) => auditEvents.push(e),
        rotationGraceMs: 10 * 60_000,
        now: () => now,
      },
    );

    expect(config.SEP10_SERVER_SECRET).toBe(k1.secret());
    expect(sep10Keyring).toBeInstanceOf(Sep10Keyring);

    const sep10Cfg = (secret: string) => ({
      serverSecret: secret,
      homeDomain: config.SEP10_HOME_DOMAIN,
      webAuthDomain: config.SEP10_HOME_DOMAIN,
      networkPassphrase: NETWORK,
    });

    // Issue challenge signed with v1 before rotation
    const challengeV1 = createChallenge(sep10Cfg(sep10Keyring.getActiveSecret()), user.publicKey());
    const txV1 = TransactionBuilder.fromXDR(challengeV1, NETWORK);
    txV1.sign(user);
    const signedV1 = txV1.toXDR();

    // Rotate secret in provider to k2 without restarting service
    provider.setSecret("operator/sep10", k2.secret(), "v2");
    const rot = await sep10Keyring.rotate(10 * 60_000, "ops:alice");
    expect(rot).toEqual({ rotated: true, version: "v2", previousVersion: "v1" });
    expect(sep10Keyring.getActiveSecret()).toBe(k2.secret());

    // During grace window: BOTH v2 challenges and in-flight v1 challenges verify cleanly
    const candidates = sep10Keyring.getVerificationSecrets();
    expect(candidates).toHaveLength(2);
    expect(candidates[0]?.version).toBe("v2");
    expect(candidates[1]?.version).toBe("v1");

    let verifiedUser: string | undefined;
    for (const c of candidates) {
      try {
        verifiedUser = verifyChallenge(sep10Cfg(c.value), signedV1);
        if (c.isPrevious) sep10Keyring.recordGraceVerification(c.version);
        break;
      } catch {
        // try previous key
      }
    }
    expect(verifiedUser).toBe(user.publicKey());

    // After grace window expires, v1 is evicted and only v2 remains active
    now += 11 * 60_000;
    const afterExpiry = sep10Keyring.getVerificationSecrets();
    expect(afterExpiry).toHaveLength(1);
    expect(afterExpiry[0]?.version).toBe("v2");

    expect(secretsManager.getAuditLog().map((e) => e.action)).toContain("secret.rotated");
    expect(secretsManager.getAuditLog().map((e) => e.action)).toContain(
      "secret.verified_previous_version",
    );
    expect(JSON.stringify(auditEvents)).not.toContain(k1.secret());
    expect(JSON.stringify(auditEvents)).not.toContain(k2.secret());
  });
});
