import { DEFAULT_ARTIFACT_CONTENT_TYPES } from "@agentflow/shared";
import { resolveSecret } from "@agentflow/stellar";
import { z } from "zod";
import {
  createSecretsProviderFromEnv,
  type SecretAuditSink,
  SecretsManager,
  type SecretsProvider,
  Sep10Keyring,
} from "./secrets.ts";

const assetSchema = z.object({
  code: z.string().min(1).max(12),
  contractId: z.string().regex(/^C[A-Z2-7]{55}$/),
  decimals: z.number().int().min(0).max(18),
});
export type AssetConfig = z.infer<typeof assetSchema>;

const envSchema = z.object({
  PORT: z.coerce.number().int().default(8787),
  HOST: z.string().default("127.0.0.1"),
  DATABASE_URL: z.string().url(),
  WEB_ORIGIN: z.string().url().default("http://localhost:5173"),
  STELLAR_RPC_URL: z.string().url().default("https://soroban-testnet.stellar.org"),
  STELLAR_NETWORK_PASSPHRASE: z.string().default("Test SDF Network ; September 2015"),
  ESCROW_CONTRACT_ID: z.string().regex(/^C[A-Z2-7]{55}$/),
  ARBITER_ADDRESS: z.string().regex(/^G[A-Z2-7]{55}$/),
  /** JSON array of {code, contractId, decimals}. */
  ASSETS: z.string().transform((s, ctx) => {
    try {
      return z.array(assetSchema).min(1).parse(JSON.parse(s));
    } catch (e) {
      ctx.addIssue({ code: "custom", message: `ASSETS: ${String(e)}` });
      return z.NEVER;
    }
  }),
  /** Signs SEP-10 challenges only. Never holds funds. */
  SEP10_SERVER_SECRET: z.string().regex(/^S[A-Z2-7]{55}$/),
  SEP10_HOME_DOMAIN: z.string().default("localhost"),
  SESSION_TTL_HOURS: z.coerce.number().int().min(1).max(720).default(24),
  /** Local directory holding content-addressed artifact files (named by SHA-256). */
  ARTIFACT_DIR: z.string().min(1).default(".agentflow/artifacts"),
  /** Largest single artifact upload, in bytes. */
  ARTIFACT_MAX_BYTES: z.coerce
    .number()
    .int()
    .min(1)
    .max(100 * 1024 * 1024)
    .default(10 * 1024 * 1024),
  /** Most artifacts (client + agent) one task may carry. */
  ARTIFACT_MAX_PER_TASK: z.coerce.number().int().min(1).max(1000).default(20),
  /** Comma-separated allowlist of upload content types (no parameters). */
  ARTIFACT_ALLOWED_CONTENT_TYPES: z
    .string()
    .default(DEFAULT_ARTIFACT_CONTENT_TYPES.join(","))
    .transform((s, ctx) => {
      const types = [
        ...new Set(
          s
            .split(",")
            .map((t) => t.trim().toLowerCase())
            .filter(Boolean),
        ),
      ];
      const mime = /^[a-z0-9][a-z0-9!#$&^_.+-]*\/[a-z0-9][a-z0-9!#$&^_.+-]*$/;
      if (!types.length || types.some((t) => !mime.test(t))) {
        ctx.addIssue({
          code: "custom",
          message:
            "must be a comma-separated list of content types like text/plain,application/pdf",
        });
        return z.NEVER;
      }
      return types;
    }),
  LOG_LEVEL: z.enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"]).default("info"),
});

export type Config = z.infer<typeof envSchema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // The SEP-10 key may come from the environment or a chmod-600 file.
  const parsed = envSchema.safeParse({
    ...env,
    SEP10_SERVER_SECRET: resolveSecret("SEP10_SERVER_SECRET", env),
  });
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`);
    throw new Error(`invalid configuration:\n${problems.join("\n")}`);
  }
  return parsed.data;
}

export interface LoadedSecretConfig {
  config: Config;
  secretsManager: SecretsManager;
  sep10Keyring: Sep10Keyring;
}

/**
 * Loads configuration using the configured secrets manager (`SECRETS_PROVIDER=
 * vault|aws|gcp|env`), enforcing least-privilege secret allowlisting, audit
 * logging, and returning a live `Sep10Keyring` for zero-downtime rotation.
 */
export async function loadConfigWithSecrets(
  env: NodeJS.ProcessEnv = process.env,
  options: {
    provider?: SecretsProvider;
    audit?: SecretAuditSink;
    rotationGraceMs?: number;
    cacheTtlMs?: number;
    now?: () => number;
  } = {},
): Promise<LoadedSecretConfig> {
  const provider = options.provider ?? createSecretsProviderFromEnv(env);
  const sep10Ref = env.SEP10_SERVER_SECRET_REF ?? "SEP10_SERVER_SECRET";
  const dbRef = env.DATABASE_URL_SECRET_REF;

  const allowedSecrets = [sep10Ref, ...(dbRef ? [dbRef] : [])];
  const secretsManager = new SecretsManager({
    provider,
    allowedSecrets,
    audit: options.audit,
    rotationGraceMs: options.rotationGraceMs,
    cacheTtlMs: options.cacheTtlMs,
    now: options.now,
  });

  const sep10Secret = await secretsManager.getSecret(sep10Ref);
  const databaseUrl = dbRef ? (await secretsManager.getSecret(dbRef)).value : env.DATABASE_URL;

  const parsed = envSchema.safeParse({
    ...env,
    SEP10_SERVER_SECRET: sep10Secret.value,
    DATABASE_URL: databaseUrl,
  });
  if (!parsed.success) {
    const problems = parsed.error.issues.map((i) => `  ${i.path.join(".")}: ${i.message}`);
    throw new Error(`invalid configuration:\n${problems.join("\n")}`);
  }

  const sep10Keyring = new Sep10Keyring(secretsManager, sep10Ref, parsed.data.SEP10_SERVER_SECRET);
  return { config: parsed.data, secretsManager, sep10Keyring };
}
