import { AwsSecretsManagerProvider } from "@agentflow/stellar";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { expect, it } from "vitest";
import { loadConfigWithSecrets } from "../config.ts";
import { awsSecretsReader, secretsReader } from "./secretsManager.ts";

const testEnv = (overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  NODE_ENV: "production",
  SECRETS_PROVIDER: "aws-secrets-manager",
  DATABASE_URL: "postgres://agentflow:agentflow-dev@127.0.0.1:55432/agentflow",
  ESCROW_CONTRACT_ID: StrKey.encodeContract(Buffer.alloc(32, 9)),
  ARBITER_ADDRESS: Keypair.random().publicKey(),
  ASSETS: JSON.stringify([
    { code: "XLM", contractId: StrKey.encodeContract(Buffer.alloc(32, 1)), decimals: 7 },
  ]),
  ...overrides,
});

it("loads required auth from AWS and ignores local key values", async () => {
  const cloudSecret = Keypair.random().secret();
  const provider = new AwsSecretsManagerProvider(
    {
      AWS_SECRET_ID_SEP10_SERVER_SECRET: "agentflow/test/sep10",
      AWS_SECRET_ID_ADMIN_API_KEY: "agentflow/test/admin",
      SEP10_SERVER_SECRET: Keypair.random().secret(),
      ADMIN_API_KEY: "local-admin-key-value",
    },
    (secretId) => (secretId.endsWith("/sep10") ? cloudSecret : "cloud-admin-key-value"),
  );
  const env = testEnv({
    AWS_SECRET_ID_SEP10_SERVER_SECRET: "agentflow/test/sep10",
    AWS_SECRET_ID_ADMIN_API_KEY: "agentflow/test/admin",
    SEP10_SERVER_SECRET: Keypair.random().secret(),
    ADMIN_API_KEY: "local-admin-key-value",
  });
  const config = await loadConfigWithSecrets(env, awsSecretsReader(env, provider));

  expect(config.SEP10_SERVER_SECRET).toBe(cloudSecret);
  expect(config.ADMIN_API_KEY).toBe("cloud-admin-key-value");
});

it("fails startup explicitly when the required cloud secret identifier is missing", async () => {
  const env = testEnv();
  const reader = secretsReader(env);
  expect(reader).toBeDefined();
  await expect(loadConfigWithSecrets(env, reader)).rejects.toThrow(
    "missing required AWS secret id: SEP10_SERVER_SECRET",
  );
});

it("requires a secrets provider for production startup", () => {
  expect(() => secretsReader({ NODE_ENV: "production" })).toThrow(
    "Secrets provider configuration required",
  );
});
