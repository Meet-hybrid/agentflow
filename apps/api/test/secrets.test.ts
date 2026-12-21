import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";
import { AwsSecretsManagerProvider } from "../src/secrets.ts";

const validEnv = (overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv => ({
  DATABASE_URL: "postgres://agentflow:agentflow-dev@127.0.0.1:55432/agentflow_test",
  ESCROW_CONTRACT_ID: `C${"A".repeat(55)}`,
  ARBITER_ADDRESS: `G${"A".repeat(55)}`,
  ASSETS: JSON.stringify([{ code: "XLM", contractId: `C${"B".repeat(55)}`, decimals: 7 }]),
  SEP10_SERVER_SECRET: `S${"A".repeat(55)}`,
  ...overrides,
});

describe("AWS Secrets Manager configuration", () => {
  it("fails closed when the required cloud secret is not configured", () => {
    expect(() =>
      loadConfig(validEnv({ SECRETS_PROVIDER: "aws-secrets-manager" })),
    ).toThrow("missing required AWS secret id: SEP10_SERVER_SECRET");
  });

  it("loads the configured secret without using a local secret value", () => {
    const env = validEnv({
      SECRETS_PROVIDER: "aws-secrets-manager",
      AWS_SECRET_ID_SEP10_SERVER_SECRET: "agentflow/testnet/sep10",
      SEP10_SERVER_SECRET: `S${"B".repeat(55)}`,
    });
    const provider = new AwsSecretsManagerProvider(env, (secretId) => {
      expect(secretId).toBe("agentflow/testnet/sep10");
      return `S${"C".repeat(55)}`;
    });

    expect(loadConfig(env, provider).SEP10_SERVER_SECRET).toBe(`S${"C".repeat(55)}`);
  });

  it("reports missing or unreadable cloud values without exposing provider output", () => {
    const missing = new AwsSecretsManagerProvider({});
    expect(() => missing.getSecret("SEP10_SERVER_SECRET")).toThrow(
      "missing required AWS secret id: SEP10_SERVER_SECRET",
    );

    const unreadable = new AwsSecretsManagerProvider(
      { AWS_SECRET_ID_SEP10_SERVER_SECRET: "test-id" },
      () => {
        throw new Error("provider detail");
      },
    );
    expect(() => unreadable.getSecret("SEP10_SERVER_SECRET")).toThrow(
      "could not load required AWS secret: SEP10_SERVER_SECRET",
    );
  });
});
