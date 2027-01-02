/**
 * Keys and signing without plaintext secrets in the repository or env files.
 *
 * - `cliSigner(alias)` signs with a Stellar CLI identity. With
 *   `stellar keys generate --secure-store` the key lives in the OS keyring and
 *   never leaves it: the CLI signs and returns the envelope.
 * - `keypairSigner(secret)` signs in memory (tests, ephemeral accounts).
 * - `resolveSecret(NAME)` reads a secret the process must hold itself (the
 *   SEP-10 challenge key) from NAME or a chmod-600 file at NAME_FILE.
 * - `AwsSecretsManagerProvider` reads named production credentials from AWS.
 */
import { execFile, execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { promisify } from "node:util";
import { Keypair, TransactionBuilder } from "@stellar/stellar-sdk";

export interface SecretProvider {
  getSecret(name: string): Promise<string>;
  getOptionalSecret(name: string): Promise<string | undefined>;
}

type ReadSecret = (secretId: string) => string | Promise<string>;

const run = promisify(execFile);

/** Runs the AWS CLI without blocking: the API reloads its keys while serving requests. */
async function readAwsSecret(secretId: string): Promise<string> {
  const { stdout } = await run(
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
    { encoding: "utf8", timeout: 15_000 },
  );
  return stdout;
}

export class AwsSecretsManagerProvider implements SecretProvider {
  private readonly env: NodeJS.ProcessEnv;
  private readonly readSecret: ReadSecret;

  constructor(env: NodeJS.ProcessEnv = process.env, readSecret: ReadSecret = readAwsSecret) {
    this.env = env;
    this.readSecret = readSecret;
  }

  async getSecret(name: string): Promise<string> {
    const secret = await this.read(name);
    if (secret === undefined) throw new Error(`missing required AWS secret id: ${name}`);
    return secret;
  }

  async getOptionalSecret(name: string): Promise<string | undefined> {
    return this.read(name);
  }

  private async read(name: string): Promise<string | undefined> {
    if (!/^[A-Z][A-Z0-9_]*$/.test(name)) throw new Error("invalid secret name");
    const secretId = this.env[`AWS_SECRET_ID_${name}`];
    if (!secretId?.trim()) return undefined;

    try {
      const value = (await this.readSecret(secretId)).trim();
      if (!value || value === "None") throw new Error();
      return value;
    } catch {
      throw new Error(`could not load required AWS secret: ${name}`);
    }
  }
}

export interface Signer {
  readonly publicKey: string;
  /** Returns the transaction envelope with this signer's signature added. */
  sign(xdr: string, networkPassphrase: string): string;
}

export function keypairSigner(secret: string): Signer {
  const kp = Keypair.fromSecret(secret);
  return {
    publicKey: kp.publicKey(),
    sign(xdr, networkPassphrase) {
      const tx = TransactionBuilder.fromXDR(xdr, networkPassphrase);
      tx.sign(kp);
      return tx.toXdr();
    },
  };
}

const ALIAS = /^[A-Za-z0-9_-]+$/;

export function cliSigner(alias: string): Signer {
  if (!ALIAS.test(alias)) throw new Error(`invalid Stellar key alias ${alias}`);
  const publicKey = execFileSync("stellar", ["keys", "address", alias], {
    encoding: "utf8",
    timeout: 30_000,
  }).trim();
  return {
    publicKey,
    sign(xdr, networkPassphrase) {
      return execFileSync(
        "stellar",
        [
          "tx",
          "sign",
          "--sign-with-key",
          alias,
          "--network-passphrase",
          networkPassphrase,
          "--quiet",
        ],
        { input: xdr, encoding: "utf8", timeout: 60_000 },
      ).trim();
    },
  };
}

export function resolveSecret(
  name: string,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (env[name]) return env[name];
  const file = env[`${name}_FILE`];
  if (file) {
    if (statSync(file).mode & 0o077)
      throw new Error(`${file} must not be readable by group or others (chmod 600)`);
    return readFileSync(file, "utf8").trim();
  }
  return undefined;
}
