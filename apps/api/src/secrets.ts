/**
 * Secrets manager integration for operator keys and service credentials (#238).
 *
 * Supports HashiCorp Vault (KV v2), AWS Secrets Manager, GCP Secret Manager,
 * and local environment/file fallback (`env`), with:
 *  - least-privilege secret allowlisting;
 *  - TTL caching and zero-downtime key rotation with grace-window verification;
 *  - strictly secret-free audit logging (fingerprints only, never raw values).
 */
import { createHash } from "node:crypto";
import { resolveSecret } from "@agentflow/stellar";

export type SecretsProviderKind = "env" | "vault" | "aws" | "gcp";

export interface SecretValue {
  value: string;
  version: string;
  provider: SecretsProviderKind;
  fetchedAt: number;
}

export interface SecretsProvider {
  readonly kind: SecretsProviderKind;
  getSecret(secretName: string, version?: string): Promise<SecretValue>;
}

export type SecretAuditAction =
  | "secret.loaded"
  | "secret.cache_hit"
  | "secret.rotated"
  | "secret.rotation_noop"
  | "secret.verified_previous_version"
  | "secret.access_denied"
  | "secret.load_failed";

export interface SecretAuditEvent {
  action: SecretAuditAction;
  provider: SecretsProviderKind;
  secretName: string;
  version?: string;
  previousVersion?: string;
  fingerprint?: string;
  actor: string;
  outcome: "ok" | "denied" | "error";
  reason?: string;
  timestamp: string;
}

export type SecretAuditSink = (event: SecretAuditEvent) => void;

export type SecretsErrorCode =
  | "SECRET_NOT_FOUND"
  | "SECRET_ACCESS_DENIED"
  | "SECRETS_PROVIDER_MISCONFIGURED"
  | "SECRETS_PROVIDER_ERROR"
  | "PRODUCTION_SECRETS_REQUIRED";

export class SecretsManagerError extends Error {
  readonly code: SecretsErrorCode;

  constructor(code: SecretsErrorCode, message: string) {
    super(message);
    this.name = "SecretsManagerError";
    this.code = code;
  }
}

/** First 12 hex characters of SHA-256(secret); safe for audit logs. */
export function secretFingerprint(value: string): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 12);
}

/** Local development fallback reading env vars or `*_FILE` via `@agentflow/stellar`. */
export class EnvSecretsProvider implements SecretsProvider {
  readonly kind: SecretsProviderKind = "env";
  private readonly env: NodeJS.ProcessEnv;
  private readonly now: () => number;

  constructor(env: NodeJS.ProcessEnv = process.env, now: () => number = Date.now) {
    this.env = env;
    this.now = now;
  }

  async getSecret(secretName: string): Promise<SecretValue> {
    const value = resolveSecret(secretName, this.env);
    if (!value) {
      throw new SecretsManagerError("SECRET_NOT_FOUND", `secret "${secretName}" not set in env`);
    }
    return {
      value,
      version: `env-${secretFingerprint(value)}`,
      provider: "env",
      fetchedAt: this.now(),
    };
  }
}

/** In-memory versioned provider for tests and staged dry runs. */
export class InMemorySecretsProvider implements SecretsProvider {
  readonly kind: SecretsProviderKind;
  private readonly store = new Map<string, { value: string; version: string }>();
  private readonly now: () => number;

  constructor(
    initial: Record<string, { value: string; version?: string }> = {},
    options: { kind?: SecretsProviderKind; now?: () => number } = {},
  ) {
    this.kind = options.kind ?? "vault";
    this.now = options.now ?? Date.now;
    for (const [name, entry] of Object.entries(initial)) {
      this.store.set(name, { value: entry.value, version: entry.version ?? "1" });
    }
  }

  setSecret(secretName: string, value: string, version: string): void {
    this.store.set(secretName, { value, version });
  }

  async getSecret(secretName: string): Promise<SecretValue> {
    const found = this.store.get(secretName);
    if (!found) {
      throw new SecretsManagerError("SECRET_NOT_FOUND", `secret "${secretName}" not found`);
    }
    return {
      value: found.value,
      version: found.version,
      provider: this.kind,
      fetchedAt: this.now(),
    };
  }
}

export interface VaultProviderOptions {
  addr: string;
  token: string;
  mount?: string;
  namespace?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/** HashiCorp Vault KV v2 HTTP provider. */
export class VaultSecretsProvider implements SecretsProvider {
  readonly kind: SecretsProviderKind = "vault";
  private readonly addr: string;
  private readonly token: string;
  private readonly mount: string;
  private readonly namespace?: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(options: VaultProviderOptions) {
    if (!options.addr || !options.token) {
      throw new SecretsManagerError(
        "SECRETS_PROVIDER_MISCONFIGURED",
        "VAULT_ADDR and VAULT_TOKEN are required for VaultSecretsProvider",
      );
    }
    this.addr = options.addr.replace(/\/$/, "");
    this.token = options.token;
    this.mount = (options.mount ?? "secret").replace(/^\/|\/$/g, "");
    this.namespace = options.namespace;
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
  }

  async getSecret(secretName: string, version?: string): Promise<SecretValue> {
    const [path, field = "value"] = secretName.split("#");
    if (!path) {
      throw new SecretsManagerError("SECRET_NOT_FOUND", `invalid Vault secret ref "${secretName}"`);
    }
    const query = version ? `?version=${encodeURIComponent(version)}` : "";
    const url = `${this.addr}/v1/${this.mount}/data/${path.replace(/^\//, "")}${query}`;
    const headers: Record<string, string> = { "x-vault-token": this.token };
    if (this.namespace) headers["x-vault-namespace"] = this.namespace;

    const res = await this.fetchImpl(url, { method: "GET", headers });
    if (res.status === 404) {
      throw new SecretsManagerError("SECRET_NOT_FOUND", `Vault secret "${path}" not found`);
    }
    if (!res.ok) {
      throw new SecretsManagerError(
        "SECRETS_PROVIDER_ERROR",
        `Vault returned HTTP ${res.status} for "${path}"`,
      );
    }
    const body = (await res.json()) as {
      data?: { data?: Record<string, unknown>; metadata?: { version?: number } };
    };
    const raw = body.data?.data?.[field];
    if (typeof raw !== "string" || !raw) {
      throw new SecretsManagerError(
        "SECRET_NOT_FOUND",
        `Vault secret "${path}" missing field "${field}"`,
      );
    }
    return {
      value: raw,
      version: String(body.data?.metadata?.version ?? "1"),
      provider: "vault",
      fetchedAt: this.now(),
    };
  }
}

export interface AwsSecretsProviderOptions {
  region: string;
  endpoint?: string;
  /** Optional custom signed fetcher (e.g. SigV4 middleware or proxy). */
  fetchImpl?: typeof fetch;
  authHeaders?: Record<string, string>;
  now?: () => number;
}

/** AWS Secrets Manager JSON-RPC provider (`GetSecretValue`). */
export class AwsSecretsManagerProvider implements SecretsProvider {
  readonly kind: SecretsProviderKind = "aws";
  private readonly endpoint: string;
  private readonly fetchImpl: typeof fetch;
  private readonly authHeaders: Record<string, string>;
  private readonly now: () => number;

  constructor(options: AwsSecretsProviderOptions) {
    if (!options.region) {
      throw new SecretsManagerError(
        "SECRETS_PROVIDER_MISCONFIGURED",
        "AWS_REGION is required for AwsSecretsManagerProvider",
      );
    }
    this.endpoint = (
      options.endpoint ?? `https://secretsmanager.${options.region}.amazonaws.com`
    ).replace(/\/$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.authHeaders = options.authHeaders ?? {};
    this.now = options.now ?? Date.now;
  }

  async getSecret(secretName: string, version?: string): Promise<SecretValue> {
    const [secretId, jsonKey] = secretName.split("#");
    const payload: Record<string, string> = { SecretId: secretId ?? secretName };
    if (version) payload.VersionId = version;

    const res = await this.fetchImpl(this.endpoint, {
      method: "POST",
      headers: {
        "content-type": "application/x-amz-json-1.1",
        "x-amz-target": "secretsmanager.GetSecretValue",
        ...this.authHeaders,
      },
      body: JSON.stringify(payload),
    });
    if (res.status === 404) {
      throw new SecretsManagerError("SECRET_NOT_FOUND", `AWS secret "${secretId}" not found`);
    }
    if (!res.ok) {
      throw new SecretsManagerError(
        "SECRETS_PROVIDER_ERROR",
        `AWS Secrets Manager returned HTTP ${res.status}`,
      );
    }
    const body = (await res.json()) as { SecretString?: string; VersionId?: string };
    if (!body.SecretString) {
      throw new SecretsManagerError(
        "SECRET_NOT_FOUND",
        `AWS secret "${secretId}" had no SecretString`,
      );
    }
    let resolved = body.SecretString;
    if (jsonKey) {
      const parsed = JSON.parse(body.SecretString) as Record<string, unknown>;
      const val = parsed[jsonKey];
      if (typeof val !== "string" || !val) {
        throw new SecretsManagerError(
          "SECRET_NOT_FOUND",
          `AWS secret "${secretId}" missing key "${jsonKey}"`,
        );
      }
      resolved = val;
    }
    return {
      value: resolved,
      version: body.VersionId ?? "AWSCURRENT",
      provider: "aws",
      fetchedAt: this.now(),
    };
  }
}

export interface GcpSecretsProviderOptions {
  projectId: string;
  accessToken: string;
  endpoint?: string;
  fetchImpl?: typeof fetch;
  now?: () => number;
}

/** Google Cloud Secret Manager REST v1 provider. */
export class GcpSecretManagerProvider implements SecretsProvider {
  readonly kind: SecretsProviderKind = "gcp";
  private readonly projectId: string;
  private readonly accessToken: string;
  private readonly endpoint: string;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;

  constructor(options: GcpSecretsProviderOptions) {
    if (!options.projectId || !options.accessToken) {
      throw new SecretsManagerError(
        "SECRETS_PROVIDER_MISCONFIGURED",
        "GCP_PROJECT_ID and GCP_SECRET_ACCESS_TOKEN are required for GcpSecretManagerProvider",
      );
    }
    this.projectId = options.projectId;
    this.accessToken = options.accessToken;
    this.endpoint = (options.endpoint ?? "https://secretmanager.googleapis.com").replace(/\/$/, "");
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.now = options.now ?? Date.now;
  }

  async getSecret(secretName: string, version = "latest"): Promise<SecretValue> {
    const url = `${this.endpoint}/v1/projects/${encodeURIComponent(this.projectId)}/secrets/${encodeURIComponent(secretName)}/versions/${encodeURIComponent(version)}:access`;
    const res = await this.fetchImpl(url, {
      method: "GET",
      headers: { authorization: `Bearer ${this.accessToken}` },
    });
    if (res.status === 404) {
      throw new SecretsManagerError("SECRET_NOT_FOUND", `GCP secret "${secretName}" not found`);
    }
    if (!res.ok) {
      throw new SecretsManagerError(
        "SECRETS_PROVIDER_ERROR",
        `GCP Secret Manager returned HTTP ${res.status}`,
      );
    }
    const body = (await res.json()) as { name?: string; payload?: { data?: string } };
    const encoded = body.payload?.data;
    if (!encoded) {
      throw new SecretsManagerError("SECRET_NOT_FOUND", `GCP secret "${secretName}" payload empty`);
    }
    const decoded = Buffer.from(encoded, "base64").toString("utf8").trim();
    const versionMatch = body.name?.match(/\/versions\/([^/]+)$/);
    return {
      value: decoded,
      version: versionMatch?.[1] ?? version,
      provider: "gcp",
      fetchedAt: this.now(),
    };
  }
}

export interface SecretsManagerOptions {
  provider: SecretsProvider;
  /** Least-privilege allowlist of secret references this service is permitted to read. */
  allowedSecrets?: readonly string[];
  /** Cache TTL in milliseconds (default 5 minutes). */
  cacheTtlMs?: number;
  /** Default grace period for previous rotated secret versions (default 15 minutes). */
  rotationGraceMs?: number;
  actor?: string;
  audit?: SecretAuditSink;
  now?: () => number;
}

interface ManagedSecretEntry {
  current: SecretValue;
  expiresAt: number;
  previous: Array<{ secret: SecretValue; validUntil: number }>;
}

/**
 * Least-privilege secrets manager with TTL caching, zero-downtime key rotation,
 * and structured secret-free audit logging.
 */
export class SecretsManager {
  readonly provider: SecretsProvider;
  private readonly allowlist: ReadonlySet<string> | null;
  private readonly cacheTtlMs: number;
  private readonly rotationGraceMs: number;
  private readonly actor: string;
  private readonly auditSink?: SecretAuditSink;
  private readonly auditLog: SecretAuditEvent[] = [];
  private readonly entries = new Map<string, ManagedSecretEntry>();
  private readonly now: () => number;

  constructor(options: SecretsManagerOptions) {
    this.provider = options.provider;
    this.allowlist = options.allowedSecrets ? new Set(options.allowedSecrets) : null;
    this.cacheTtlMs = Math.max(0, options.cacheTtlMs ?? 5 * 60_000);
    this.rotationGraceMs = Math.max(0, options.rotationGraceMs ?? 15 * 60_000);
    this.actor = options.actor ?? "agentflow-api";
    this.auditSink = options.audit;
    this.now = options.now ?? Date.now;
  }

  private recordAudit(event: Omit<SecretAuditEvent, "timestamp">): void {
    const full: SecretAuditEvent = {
      ...event,
      timestamp: new Date(this.now()).toISOString(),
    };
    this.auditLog.push(full);
    try {
      this.auditSink?.(full);
    } catch {
      // Audit sink errors must never crash secret loading.
    }
  }

  getAuditLog(): readonly SecretAuditEvent[] {
    return this.auditLog.map((e) => ({ ...e }));
  }

  private assertAllowed(secretName: string): void {
    if (this.allowlist && !this.allowlist.has(secretName)) {
      this.recordAudit({
        action: "secret.access_denied",
        provider: this.provider.kind,
        secretName,
        actor: this.actor,
        outcome: "denied",
        reason: "secret_not_in_allowlist",
      });
      throw new SecretsManagerError(
        "SECRET_ACCESS_DENIED",
        `access to secret "${secretName}" denied by least-privilege policy`,
      );
    }
  }

  async getSecret(secretName: string, opts: { forceRefresh?: boolean } = {}): Promise<SecretValue> {
    this.assertAllowed(secretName);
    const now = this.now();
    const existing = this.entries.get(secretName);
    if (!opts.forceRefresh && existing && now < existing.expiresAt) {
      this.recordAudit({
        action: "secret.cache_hit",
        provider: this.provider.kind,
        secretName,
        version: existing.current.version,
        fingerprint: secretFingerprint(existing.current.value),
        actor: this.actor,
        outcome: "ok",
      });
      return { ...existing.current };
    }

    try {
      const fetched = await this.provider.getSecret(secretName);
      this.entries.set(secretName, {
        current: fetched,
        expiresAt: now + this.cacheTtlMs,
        previous: existing ? existing.previous.filter((p) => p.validUntil > now) : [],
      });
      this.recordAudit({
        action: "secret.loaded",
        provider: fetched.provider,
        secretName,
        version: fetched.version,
        fingerprint: secretFingerprint(fetched.value),
        actor: this.actor,
        outcome: "ok",
      });
      return { ...fetched };
    } catch (error) {
      this.recordAudit({
        action: "secret.load_failed",
        provider: this.provider.kind,
        secretName,
        actor: this.actor,
        outcome: "error",
        reason: error instanceof Error ? error.message : String(error),
      });
      throw error;
    }
  }

  /**
   * Rotates a secret without downtime: fetches the latest version from the
   * backend provider and retains the prior version for `graceMs` so in-flight
   * tokens/challenges signed with the old key remain valid during rollout.
   */
  async rotate(
    secretName: string,
    opts: { graceMs?: number; actor?: string } = {},
  ): Promise<{ rotated: boolean; version: string; previousVersion?: string }> {
    this.assertAllowed(secretName);
    const now = this.now();
    const graceMs = opts.graceMs ?? this.rotationGraceMs;
    const actor = opts.actor ?? this.actor;
    const existing = this.entries.get(secretName);
    const fetched = await this.provider.getSecret(secretName);

    if (existing && existing.current.value === fetched.value) {
      existing.expiresAt = now + this.cacheTtlMs;
      this.recordAudit({
        action: "secret.rotation_noop",
        provider: fetched.provider,
        secretName,
        version: fetched.version,
        fingerprint: secretFingerprint(fetched.value),
        actor,
        outcome: "ok",
      });
      return { rotated: false, version: fetched.version };
    }

    const previous = existing ? existing.previous.filter((p) => p.validUntil > now) : [];
    if (existing && graceMs > 0) {
      previous.unshift({ secret: existing.current, validUntil: now + graceMs });
    }

    this.entries.set(secretName, {
      current: fetched,
      expiresAt: now + this.cacheTtlMs,
      previous,
    });

    this.recordAudit({
      action: "secret.rotated",
      provider: fetched.provider,
      secretName,
      version: fetched.version,
      previousVersion: existing?.current.version,
      fingerprint: secretFingerprint(fetched.value),
      actor,
      outcome: "ok",
    });

    return {
      rotated: true,
      version: fetched.version,
      previousVersion: existing?.current.version,
    };
  }

  /**
   * Returns all currently valid values for verification (active first, then
   * unexpired grace-window previous versions).
   */
  getActiveAndGraceSecrets(secretName: string): SecretValue[] {
    const existing = this.entries.get(secretName);
    if (!existing) return [];
    const now = this.now();
    existing.previous = existing.previous.filter((p) => p.validUntil > now);
    return [existing.current, ...existing.previous.map((p) => p.secret)];
  }

  recordPreviousVersionVerified(secretName: string, version: string): void {
    this.recordAudit({
      action: "secret.verified_previous_version",
      provider: this.provider.kind,
      secretName,
      version,
      actor: this.actor,
      outcome: "ok",
    });
  }
}

/** Live SEP-10 key ring backed by `SecretsManager` for zero-downtime rotation. */
export class Sep10Keyring {
  private readonly manager: SecretsManager;
  private readonly secretRef: string;
  private activeSecret: string;

  constructor(manager: SecretsManager, secretRef: string, initialSecret: string) {
    this.manager = manager;
    this.secretRef = secretRef;
    this.activeSecret = initialSecret;
  }

  getActiveSecret(): string {
    const versions = this.manager.getActiveAndGraceSecrets(this.secretRef);
    return versions[0]?.value ?? this.activeSecret;
  }

  getVerificationSecrets(): Array<{ value: string; version: string; isPrevious: boolean }> {
    const versions = this.manager.getActiveAndGraceSecrets(this.secretRef);
    if (versions.length === 0) {
      return [{ value: this.activeSecret, version: "initial", isPrevious: false }];
    }
    return versions.map((v, idx) => ({
      value: v.value,
      version: v.version,
      isPrevious: idx > 0,
    }));
  }

  async rotate(graceMs?: number, actor?: string) {
    const result = await this.manager.rotate(this.secretRef, { graceMs, actor });
    const latest = this.manager.getActiveAndGraceSecrets(this.secretRef)[0];
    if (latest) this.activeSecret = latest.value;
    return result;
  }

  recordGraceVerification(version: string): void {
    this.manager.recordPreviousVersionVerified(this.secretRef, version);
  }
}

/** Instantiates the configured `SecretsProvider` from environment variables. */
export function createSecretsProviderFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl?: typeof fetch,
): SecretsProvider {
  const kind = (env.SECRETS_PROVIDER ?? "env").trim().toLowerCase() as SecretsProviderKind;
  if (
    env.NODE_ENV === "production" &&
    kind === "env" &&
    env.ALLOW_ENV_SECRETS_IN_PRODUCTION !== "1"
  ) {
    throw new SecretsManagerError(
      "PRODUCTION_SECRETS_REQUIRED",
      "SECRETS_PROVIDER must be set to vault, aws, or gcp in production (plain env secrets are disallowed)",
    );
  }

  if (kind === "env") {
    return new EnvSecretsProvider(env);
  }
  if (kind === "vault") {
    return new VaultSecretsProvider({
      addr: env.VAULT_ADDR ?? "",
      token: env.VAULT_TOKEN ?? "",
      mount: env.VAULT_KV_MOUNT,
      namespace: env.VAULT_NAMESPACE,
      fetchImpl,
    });
  }
  if (kind === "aws") {
    return new AwsSecretsManagerProvider({
      region: env.AWS_REGION ?? "",
      endpoint: env.AWS_SECRETS_ENDPOINT,
      fetchImpl,
    });
  }
  if (kind === "gcp") {
    return new GcpSecretManagerProvider({
      projectId: env.GCP_PROJECT_ID ?? "",
      accessToken: env.GCP_SECRET_ACCESS_TOKEN ?? "",
      endpoint: env.GCP_SECRETS_ENDPOINT,
      fetchImpl,
    });
  }

  throw new SecretsManagerError(
    "SECRETS_PROVIDER_MISCONFIGURED",
    `unsupported SECRETS_PROVIDER "${kind}"; expected env, vault, aws, or gcp`,
  );
}
