import { readFile } from "node:fs/promises";
import { AwsSecretsManagerProvider, type SecretProvider } from "@agentflow/stellar";
import { Keypair } from "@stellar/stellar-sdk";
import { z } from "zod";

type SecretName = "database" | "auth";
type Audit = (event: {
  provider: "vault";
  name: SecretName;
  action: "load" | "refresh" | "rotate" | "error";
  version?: number;
}) => void;
const envelope = z.object({
  data: z.object({
    metadata: z.object({ version: z.number().int().positive() }),
    data: z.unknown(),
  }),
});
const database = z.object({ DATABASE_URL: z.string().url() });
const auth = z.object({
  SEP10_SERVER_SECRET: z.string().min(1),
  ADMIN_API_KEY: z.string().min(16).optional(),
});
type Keys = z.infer<typeof auth>;
export interface RuntimeKeys extends Keys {
  previous?: { keys: Keys; until: number };
}

export function previousKeys(keys: RuntimeKeys): Keys | undefined {
  return keys.previous && keys.previous.until > Date.now() ? keys.previous.keys : undefined;
}

// A Vault agent renews the token file. This process never needs write access.
export interface SecretsReader {
  database(): Promise<string>;
  auth(): Promise<Keys>;
}

function vaultBackend(
  env: NodeJS.ProcessEnv,
  request: typeof fetch = fetch,
  audit: Audit = (event) => console.info(JSON.stringify({ time: Date.now(), ...event })),
) {
  if (env.NODE_ENV !== "production" && !env.SECRETS_PROVIDER) return undefined;
  const file = env.VAULT_TOKEN_FILE;
  const mount = env.VAULT_MOUNT ?? "secret";
  if (
    env.SECRETS_PROVIDER !== "vault" ||
    !file ||
    !env.VAULT_ADDR ||
    !/^[-_a-zA-Z0-9]+$/.test(mount)
  )
    throw new Error("Vault configuration required");
  const url = new URL(env.VAULT_ADDR);
  if (url.protocol !== "https:" || url.username || url.password)
    throw new Error("Vault requires HTTPS");
  const versions = new Map<SecretName, number>();
  const tokenPath = file;
  async function read<T>(name: SecretName, validate: (input: unknown) => T): Promise<T> {
    try {
      const token = (await readFile(tokenPath, "utf8")).trim();
      if (!token) throw new Error();
      const response = await request(new URL(`/v1/${mount}/data/agentflow/${name}`, url), {
        headers: { "X-Vault-Token": token },
        redirect: "error",
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) throw new Error();
      const {
        data: {
          data,
          metadata: { version },
        },
      } = envelope.parse(await response.json());
      const parsed = validate(data);
      const last = versions.get(name);
      versions.set(name, version);
      audit({
        provider: "vault",
        name,
        action: last === undefined ? "load" : last === version ? "refresh" : "rotate",
        version,
      });
      return parsed;
    } catch {
      audit({ provider: "vault", name, action: "error" });
      throw new Error(`Vault ${name} unavailable or invalid`);
    }
  }
  return {
    database: () => read("database", (data) => database.parse(data).DATABASE_URL),
    auth: () =>
      read("auth", (data) => {
        const keys = auth.parse(data);
        Keypair.fromSecret(keys.SEP10_SERVER_SECRET);
        return keys;
      }),
  };
}

export function awsSecretsReader(
  env: NodeJS.ProcessEnv,
  provider: SecretProvider = new AwsSecretsManagerProvider(env),
): SecretsReader {
  return {
    database: async () => {
      if (!env.DATABASE_URL?.trim()) {
        throw new Error("DATABASE_URL is required when using AWS Secrets Manager");
      }
      return env.DATABASE_URL;
    },
    auth: async () => {
      const [SEP10_SERVER_SECRET, ADMIN_API_KEY] = await Promise.all([
        provider.getSecret("SEP10_SERVER_SECRET"),
        provider.getOptionalSecret("ADMIN_API_KEY"),
      ]);
      try {
        Keypair.fromSecret(SEP10_SERVER_SECRET);
        if (ADMIN_API_KEY !== undefined && ADMIN_API_KEY.length < 16) throw new Error();
      } catch {
        throw new Error("AWS authentication secret value invalid");
      }
      return { SEP10_SERVER_SECRET, ADMIN_API_KEY };
    },
  };
}

export function secretsReader(
  env: NodeJS.ProcessEnv,
  request: typeof fetch = fetch,
  audit: Audit = (event) => console.info(JSON.stringify({ time: Date.now(), ...event })),
  awsProvider: SecretProvider = new AwsSecretsManagerProvider(env),
): SecretsReader | undefined {
  const name = env.SECRETS_PROVIDER;
  if (!name && env.NODE_ENV !== "production") return undefined;
  if (name === "vault") return vaultBackend(env, request, audit);
  if (name === "aws-secrets-manager") return awsSecretsReader(env, awsProvider);
  if (name === "environment" && env.NODE_ENV !== "production") return undefined;
  throw new Error("Secrets provider configuration required");
}

// Kept for the migration CLI's existing import; the selected provider may be AWS.
export function vaultReader(
  env: NodeJS.ProcessEnv,
  request: typeof fetch = fetch,
  audit: Audit = (event) => console.info(JSON.stringify({ time: Date.now(), ...event })),
) {
  return secretsReader(env, request, audit);
}

export async function refreshKeys(active: RuntimeKeys, load: () => Promise<Keys>) {
  if (active.previous && !previousKeys(active)) delete active.previous;
  const next = await load();
  if (
    next.SEP10_SERVER_SECRET === active.SEP10_SERVER_SECRET &&
    next.ADMIN_API_KEY === active.ADMIN_API_KEY
  )
    return;
  const { SEP10_SERVER_SECRET, ADMIN_API_KEY } = active;
  active.previous = { keys: { SEP10_SERVER_SECRET, ADMIN_API_KEY }, until: Date.now() + 300_000 };
  active.SEP10_SERVER_SECRET = next.SEP10_SERVER_SECRET;
  active.ADMIN_API_KEY = next.ADMIN_API_KEY;
}
