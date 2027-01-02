import { DEFAULT_ARTIFACT_CONTENT_TYPES } from "@agentflow/shared";
import { resolveSecret } from "@agentflow/stellar";
import { StrKey } from "@stellar/stellar-sdk";
import { z } from "zod";
import { type RuntimeKeys, secretsReader } from "./services/secretsManager.ts";

const requiredString = (invalid: string) =>
  z.string({
    error: (issue) => (issue.input === undefined ? "is required" : invalid),
  });

const contractIdSchema = requiredString("must be a string").regex(
  /^C[A-Z2-7]{55}$/,
  "must be a valid Stellar contract ID (C..., 56 characters)",
);

const assetSchema = z.object({
  code: requiredString("must be a string")
    .min(1, "must not be empty")
    .max(12, "must be at most 12 characters"),
  contractId: contractIdSchema,
  decimals: z
    .number({ error: "is required" })
    .int("must be an integer")
    .min(0, "must be between 0 and 18")
    .max(18, "must be between 0 and 18"),
});
export type AssetConfig = z.infer<typeof assetSchema>;

const assetListSchema = z.array(assetSchema).min(1, "must contain at least one asset");

const rateLimitRuleSchema = z.object({
  max: z.number().int().min(1).max(100_000),
  windowMs: z.number().int().min(1_000).max(3_600_000),
});

const endpointRateLimitSchema = z.object({
  ip: rateLimitRuleSchema.optional(),
  user: rateLimitRuleSchema.optional(),
});

const rateLimitsSchema = z
  .object({
    default: z.object({
      ip: rateLimitRuleSchema,
      user: rateLimitRuleSchema,
    }),
    routes: z.record(z.string(), endpointRateLimitSchema),
  })
  .superRefine(({ routes }, ctx) => {
    for (const route of Object.keys(routes)) {
      if (!/^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) \/[^\s]*$/.test(route)) {
        ctx.addIssue({
          code: "custom",
          message: `invalid route key "${route}"; use "METHOD /route/:param"`,
        });
      }
    }
  });

const DEFAULT_RATE_LIMITS = JSON.stringify({
  default: {
    ip: { max: 300, windowMs: 60_000 },
    user: { max: 300, windowMs: 60_000 },
  },
  routes: {
    "POST /auth/challenge": {
      ip: { max: 20, windowMs: 60_000 },
      user: { max: 20, windowMs: 60_000 },
    },
    "POST /auth/token": {
      ip: { max: 20, windowMs: 60_000 },
      user: { max: 20, windowMs: 60_000 },
    },
    "POST /tasks/sync": {
      ip: { max: 30, windowMs: 60_000 },
      user: { max: 30, windowMs: 60_000 },
    },
    "POST /tasks/:id/sync": {
      ip: { max: 30, windowMs: 60_000 },
      user: { max: 30, windowMs: 60_000 },
    },
    "POST /tasks/:id/artifacts": {
      ip: { max: 60, windowMs: 60_000 },
      user: { max: 60, windowMs: 60_000 },
    },
  },
});

const envSchema = z.object({
  PORT: z.coerce
    .number({ error: "must be a number" })
    .int("must be an integer")
    .min(1, "must be between 1 and 65535")
    .max(65535, "must be between 1 and 65535")
    .default(8787),
  HOST: z.string().min(1, "must not be empty").default("127.0.0.1"),
  DATABASE_URL: requiredString("must be a string").url({ error: "must be a valid URL" }),
  WEB_ORIGIN: z.string().url({ error: "must be a valid URL" }).default("http://localhost:5173"),
  STELLAR_RPC_URL: z
    .string()
    .url({ error: "must be a valid URL" })
    .default("https://soroban-testnet.stellar.org"),
  STELLAR_HORIZON_URL: z
    .string()
    .url({ error: "must be a valid URL" })
    .default("https://horizon-testnet.stellar.org"),
  STELLAR_NETWORK_PASSPHRASE: z
    .string()
    .min(1, "must not be empty")
    .default("Test SDF Network ; September 2015"),
  ESCROW_CONTRACT_ID: contractIdSchema,
  ARBITER_ADDRESS: requiredString("must be a string").regex(
    /^G[A-Z2-7]{55}$/,
    "must be a valid Stellar public key (G..., 56 characters)",
  ),
  /** JSON array of {code, contractId, decimals}. */
  ASSETS: requiredString("must be a string").transform((raw, ctx) => {
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch (e) {
      ctx.addIssue({
        code: "custom",
        message: `must be valid JSON (${e instanceof Error ? e.message : String(e)})`,
      });
      return z.NEVER;
    }
    const parsed = assetListSchema.safeParse(value);
    if (!parsed.success) {
      for (const issue of parsed.error.issues) {
        ctx.addIssue({
          code: "custom",
          path: issue.path,
          message: issue.message,
        });
      }
      return z.NEVER;
    }
    const firstIndexByCode = new Map<string, number>();
    parsed.data.forEach((asset, index) => {
      const firstIndex = firstIndexByCode.get(asset.code);
      if (firstIndex === undefined) {
        firstIndexByCode.set(asset.code, index);
      } else {
        ctx.addIssue({
          code: "custom",
          path: [index, "code"],
          message: `duplicate asset code ${asset.code} (already defined at index ${firstIndex})`,
        });
      }
    });
    return parsed.data;
  }),
  /** Signs SEP-10 challenges only. Never holds funds. */
  SEP10_SERVER_SECRET: requiredString("must be a string").regex(
    /^S[A-Z2-7]{55}$/,
    "must be a valid Stellar secret key (S..., 56 characters)",
  ),
  SEP10_HOME_DOMAIN: z.string().min(1, "must not be empty").default("localhost"),
  SESSION_TTL_HOURS: z.coerce
    .number({ error: "must be a number" })
    .int("must be an integer")
    .min(1, "must be between 1 and 720")
    .max(720, "must be between 1 and 720")
    .default(24),
  /**
   * Where js-function submissions are verified: `process` is a locked-down
   * child process (cannot block the network); `container` is a container with
   * no network (#214).
   */
  EXECUTOR_MODE: z.enum(["process", "container"]).default("process"),
  /** Executor image, built from services/executor/Dockerfile. */
  EXECUTOR_IMAGE: z.string().min(1, "must not be empty").default("agentflow-executor"),
  /** Container CLI used for `container` mode. */
  EXECUTOR_CLI: z.string().min(1, "must not be empty").default("docker"),
  /** Local directory holding content-addressed artifact files (named by SHA-256). */
  ARTIFACT_DIR: z.string().min(1, "must not be empty").default(".agentflow/artifacts"),
  /** Largest single artifact upload, in bytes. */
  ARTIFACT_MAX_BYTES: z.coerce
    .number({ error: "must be a number" })
    .int("must be an integer")
    .min(1, "must be between 1 and 104857600")
    .max(100 * 1024 * 1024, "must be between 1 and 104857600")
    .default(10 * 1024 * 1024),
  /** Most artifacts (client + agent) one task may carry. */
  ARTIFACT_MAX_PER_TASK: z.coerce
    .number({ error: "must be a number" })
    .int("must be an integer")
    .min(1, "must be between 1 and 1000")
    .max(1000, "must be between 1 and 1000")
    .default(20),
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
  /** HTTP email API that accepts {from, to, subject, text} with a bearer key (#217). */
  EMAIL_API_URL: z.url({ protocol: /^https$/, error: "must be an https URL" }).optional(),
  EMAIL_API_KEY: z.string().min(1, "must not be empty").optional(),
  /** Sender, for example "AgentFlow <notices@example.com>". */
  EMAIL_FROM: z.string().min(3, "must not be empty").optional(),
  LOG_LEVEL: z
    .enum(["fatal", "error", "warn", "info", "debug", "trace", "silent"], {
      error: "must be one of fatal, error, warn, info, debug, trace, silent",
    })
    .default("info"),
  /** Run the background worker in-process with the API (set to 0 to disable). */
  RUN_WORKER: z
    .enum(["0", "1"], { error: "must be 0 or 1" })
    .default("1")
    .transform((v) => v === "1"),
  /** Optional admin key for querying audit logs (GET /admin/audit-logs). */
  ADMIN_API_KEY: z.string().min(16).optional(),
  /** Per-IP and per-user request limits; endpoint keys are "METHOD /route/:param". */
  API_RATE_LIMITS: z
    .string()
    .default(DEFAULT_RATE_LIMITS)
    .transform((value, ctx) => {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(value);
      } catch (e) {
        ctx.addIssue({ code: "custom", message: `must be valid JSON: ${String(e)}` });
        return z.NEVER;
      }
      const parsed = rateLimitsSchema.safeParse(parsedJson);
      if (!parsed.success) {
        ctx.addIssue({
          code: "custom",
          message: parsed.error.issues.map((issue) => issue.message).join("; "),
        });
        return z.NEVER;
      }
      return parsed.data;
    }),
  /** Optional fee-bump sponsorship; the sponsor key pays network fees. */
  SPONSOR_ENABLED: z
    .enum(["true", "false"])
    .default("false")
    .transform((v) => v === "true"),
  SPONSOR_SECRET: z
    .string()
    .refine(
      (key) => StrKey.isValidEd25519SecretSeed(key),
      "must be a valid Stellar secret key (S..., 56 characters)",
    )
    .optional(),
  /** Most the sponsor pays per transaction, in stroops, including the Soroban resource fee. */
  SPONSOR_MAX_FEE: z.coerce.number().int().min(100).max(Number.MAX_SAFE_INTEGER).default(2_000_000),
});

export type Config = z.infer<typeof envSchema> & RuntimeKeys;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // Signing keys may come from the environment or a chmod-600 file.
  let sep10Secret: string | undefined;
  let sep10SecretProblem: string | undefined;
  try {
    sep10Secret = resolveSecret("SEP10_SERVER_SECRET", env);
  } catch (e) {
    const field = env.SEP10_SERVER_SECRET_FILE ? "SEP10_SERVER_SECRET_FILE" : "SEP10_SERVER_SECRET";
    sep10SecretProblem = `  ${field}: ${e instanceof Error ? e.message : String(e)}`;
  }
  let sponsorSecret: string | undefined;
  let sponsorSecretProblem: string | undefined;
  try {
    sponsorSecret = resolveSecret("SPONSOR_SECRET", env);
  } catch (e) {
    const field = env.SPONSOR_SECRET_FILE ? "SPONSOR_SECRET_FILE" : "SPONSOR_SECRET";
    sponsorSecretProblem = `  ${field}: ${e instanceof Error ? e.message : String(e)}`;
  }

  const parsed = envSchema.safeParse({
    ...env,
    SEP10_SERVER_SECRET: sep10Secret,
    SPONSOR_SECRET: sponsorSecret,
  });
  const problems = parsed.success
    ? []
    : parsed.error.issues.map((i) => `  ${i.path.join(".") || "(root)"}: ${i.message}`);
  if (sep10SecretProblem) problems.push(sep10SecretProblem);
  if (sponsorSecretProblem) problems.push(sponsorSecretProblem);
  if (problems.length > 0 || !parsed.success) {
    throw new Error(`invalid configuration:\n${problems.join("\n")}`);
  }
  if (parsed.data.SPONSOR_ENABLED && !parsed.data.SPONSOR_SECRET) {
    throw new Error("invalid configuration:\n  SPONSOR_SECRET: required when SPONSOR_ENABLED=true");
  }
  return parsed.data;
}

export async function loadConfigWithSecrets(
  env: NodeJS.ProcessEnv = process.env,
  secrets = secretsReader(env),
): Promise<Config> {
  if (!secrets) return loadConfig(env);
  const [DATABASE_URL, keys] = await Promise.all([secrets.database(), secrets.auth()]);
  return loadConfig({
    ...env,
    DATABASE_URL,
    SEP10_SERVER_SECRET: keys.SEP10_SERVER_SECRET,
    ADMIN_API_KEY: keys.ADMIN_API_KEY,
  });
}

export async function loadWorkerConfig(env: NodeJS.ProcessEnv = process.env) {
  const secrets = secretsReader(env);
  const schema = envSchema.pick({
    HOST: true,
    DATABASE_URL: true,
    STELLAR_RPC_URL: true,
    STELLAR_NETWORK_PASSPHRASE: true,
    ESCROW_CONTRACT_ID: true,
    ARBITER_ADDRESS: true,
    WEB_ORIGIN: true,
    EMAIL_API_URL: true,
    EMAIL_API_KEY: true,
    EMAIL_FROM: true,
    LOG_LEVEL: true,
  });
  const parsed = schema.safeParse({
    ...env,
    DATABASE_URL: secrets ? await secrets.database() : env.DATABASE_URL,
  });
  if (!parsed.success) throw new Error("Invalid worker database or network configuration");
  return parsed.data;
}
