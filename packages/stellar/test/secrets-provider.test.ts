import { describe, expect, it } from "vitest";
import { AwsSecretsManagerProvider } from "../src/secrets.ts";

describe("AWS Secrets Manager provider", () => {
  it("loads only the configured cloud value", () => {
    const provider = new AwsSecretsManagerProvider(
      {
        AWS_SECRET_ID_AGENTFLOW_AGENT_KEY: "agentflow/test/agent-key",
        AGENTFLOW_AGENT_KEY: "local-value",
      },
      (secretId) => {
        expect(secretId).toBe("agentflow/test/agent-key");
        return "  cloud-value\n";
      },
    );

    expect(provider.getSecret("AGENTFLOW_AGENT_KEY")).toBe("cloud-value");
  });

  it("fails explicitly for missing identifiers or unreadable values", () => {
    expect(() => new AwsSecretsManagerProvider({}).getSecret("ARBITER_SECRET")).toThrow(
      "missing required AWS secret id: ARBITER_SECRET",
    );

    const unreadable = new AwsSecretsManagerProvider(
      { AWS_SECRET_ID_DEPLOYER_SECRET: "agentflow/test/deployer" },
      () => {
        throw new Error("provider response includes private details");
      },
    );
    expect(() => unreadable.getSecret("DEPLOYER_SECRET")).toThrow(
      "could not load required AWS secret: DEPLOYER_SECRET",
    );
  });

  it("does not permit secret names to become arbitrary AWS lookups", () => {
    const provider = new AwsSecretsManagerProvider({});
    expect(() => provider.getSecret("agent/../key")).toThrow("invalid secret name");
    expect(provider.getOptionalSecret("ADMIN_API_KEY")).toBeUndefined();
  });
});
