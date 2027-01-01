import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { AwsSecretsManagerProvider } from "../src/secrets.ts";

describe("AWS Secrets Manager provider", () => {
  it("loads only the configured cloud value", async () => {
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

    expect(await provider.getSecret("AGENTFLOW_AGENT_KEY")).toBe("cloud-value");
  });

  it("fails explicitly for missing identifiers or unreadable values", async () => {
    await expect(new AwsSecretsManagerProvider({}).getSecret("ARBITER_SECRET")).rejects.toThrow(
      "missing required AWS secret id: ARBITER_SECRET",
    );

    const unreadable = new AwsSecretsManagerProvider(
      { AWS_SECRET_ID_DEPLOYER_SECRET: "agentflow/test/deployer" },
      () => {
        throw new Error("provider response includes private details");
      },
    );
    await expect(unreadable.getSecret("DEPLOYER_SECRET")).rejects.toThrow(
      "could not load required AWS secret: DEPLOYER_SECRET",
    );
  });

  it("does not permit secret names to become arbitrary AWS lookups", async () => {
    const provider = new AwsSecretsManagerProvider({});
    await expect(provider.getSecret("agent/../key")).rejects.toThrow("invalid secret name");
    expect(await provider.getOptionalSecret("ADMIN_API_KEY")).toBeUndefined();
  });

  it("does not block other work while the AWS CLI runs", async () => {
    const dir = mkdtempSync(join(tmpdir(), "af-aws-"));
    const path = process.env.PATH;
    try {
      writeFileSync(join(dir, "aws"), "#!/bin/sh\nsleep 0.3\necho cloud-value\n", { mode: 0o755 });
      process.env.PATH = `${dir}:${path}`;
      let ticks = 0;
      const timer = setInterval(() => ticks++, 10);
      const provider = new AwsSecretsManagerProvider({ AWS_SECRET_ID_ADMIN_API_KEY: "test/admin" });
      const value = await provider.getSecret("ADMIN_API_KEY");
      clearInterval(timer);
      expect(value).toBe("cloud-value");
      expect(ticks).toBeGreaterThan(2);
    } finally {
      process.env.PATH = path;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
