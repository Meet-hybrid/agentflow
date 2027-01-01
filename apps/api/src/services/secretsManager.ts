import { readFile } from "node:fs/promises";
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
export function vaultReader(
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
