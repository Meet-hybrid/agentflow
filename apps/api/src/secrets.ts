import { execFileSync } from "node:child_process";

export interface SecretProvider {
  getSecret(name: string): string;
}

type ReadSecret = (secretId: string) => string;

export class AwsSecretsManagerProvider implements SecretProvider {
  constructor(
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly readSecret: ReadSecret = (secretId) =>
      execFileSync(
        "aws",
        [
          "secretsmanager",
          "get-secret-value",
          "--secret-id",
          secretId,
          "--query",
          "SecretString",
          "--output",
          "text",
        ],
        { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 15_000 },
      ),
  ) {}

  getSecret(name: string): string {
    if (!/^[A-Z][A-Z0-9_]*$/.test(name)) throw new Error("invalid secret name");
    const secretId = this.env[`AWS_SECRET_ID_${name}`];
    if (!secretId?.trim()) throw new Error(`missing required AWS secret id: ${name}`);

    try {
      const value = this.readSecret(secretId).trim();
      if (!value || value === "None") throw new Error();
      return value;
    } catch {
      throw new Error(`could not load required AWS secret: ${name}`);
    }
  }
}
