import { spawnSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, StrKey } from "@stellar/stellar-sdk";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.ts";

const API_DIR = fileURLToPath(new URL("..", import.meta.url));

const asset = (overrides: Record<string, unknown> = {}) => ({
  code: "XLM",
  contractId: StrKey.encodeContract(Buffer.alloc(32, 1)),
  decimals: 7,
  ...overrides,
});

function baseEnv(): NodeJS.ProcessEnv {
  return {
    DATABASE_URL: "postgres://agentflow:agentflow-dev@127.0.0.1:55432/agentflow",
    ESCROW_CONTRACT_ID: StrKey.encodeContract(Buffer.alloc(32, 9)),
    ARBITER_ADDRESS: Keypair.random().publicKey(),
    ASSETS: JSON.stringify([asset()]),
    SEP10_SERVER_SECRET: Keypair.random().secret(),
  };
}

function configError(env: NodeJS.ProcessEnv): string {
  try {
    loadConfig(env);
  } catch (e) {
    return e instanceof Error ? e.message : String(e);
  }
  throw new Error("expected loadConfig to throw");
}

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("startup configuration validation", () => {
  it("parses a minimal valid environment and applies defaults", () => {
    const env = baseEnv();
    const config = loadConfig(env);
    expect(config.DATABASE_URL).toBe(env.DATABASE_URL);
    expect(config.ESCROW_CONTRACT_ID).toBe(env.ESCROW_CONTRACT_ID);
    expect(config.ARBITER_ADDRESS).toBe(env.ARBITER_ADDRESS);
    expect(config.ASSETS).toEqual([asset()]);
    expect(config.SEP10_SERVER_SECRET).toBe(env.SEP10_SERVER_SECRET);
    expect(config.PORT).toBe(8787);
    expect(config.HOST).toBe("127.0.0.1");
    expect(config.LOG_LEVEL).toBe("info");
    expect(config.RUN_WORKER).toBe(true);
    expect(config.ARTIFACT_MAX_PER_TASK).toBe(20);
  });

  it("parses explicit overrides", () => {
    const otherAsset = {
      code: "USDC",
      contractId: StrKey.encodeContract(Buffer.alloc(32, 2)),
      decimals: 6,
    };
    const config = loadConfig({
      ...baseEnv(),
      PORT: "9090",
      LOG_LEVEL: "debug",
      RUN_WORKER: "0",
      ASSETS: JSON.stringify([asset(), otherAsset]),
      SESSION_TTL_HOURS: "48",
    });
    expect(config.PORT).toBe(9090);
    expect(config.LOG_LEVEL).toBe("debug");
    expect(config.RUN_WORKER).toBe(false);
    expect(config.ASSETS).toEqual([asset(), otherAsset]);
    expect(config.SESSION_TTL_HOURS).toBe(48);
  });

  const requiredFields = [
    "DATABASE_URL",
    "ESCROW_CONTRACT_ID",
    "ARBITER_ADDRESS",
    "ASSETS",
    "SEP10_SERVER_SECRET",
  ] as const;

  it.each(requiredFields)("rejects missing required field %s with its name", (field) => {
    const env = baseEnv();
    delete env[field];
    const message = configError(env);
    expect(message).toContain("invalid configuration");
    expect(message).toContain(`${field}: is required`);
  });

  it("reports every missing required field in one error", () => {
    const message = configError({});
    for (const field of requiredFields) {
      expect(message).toContain(`${field}: is required`);
    }
  });

  it("rejects invalid URLs and Stellar identifiers with named fields", () => {
    expect(configError({ ...baseEnv(), DATABASE_URL: "not-a-url" })).toContain(
      "DATABASE_URL: must be a valid URL",
    );
    expect(configError({ ...baseEnv(), WEB_ORIGIN: "not-a-url" })).toContain(
      "WEB_ORIGIN: must be a valid URL",
    );
    expect(configError({ ...baseEnv(), ESCROW_CONTRACT_ID: "not-a-contract" })).toContain(
      "ESCROW_CONTRACT_ID: must be a valid Stellar contract ID",
    );
    expect(configError({ ...baseEnv(), ARBITER_ADDRESS: "not-an-address" })).toContain(
      "ARBITER_ADDRESS: must be a valid Stellar public key",
    );
    expect(configError({ ...baseEnv(), SEP10_SERVER_SECRET: "not-a-secret" })).toContain(
      "SEP10_SERVER_SECRET: must be a valid Stellar secret key",
    );
  });

  it("rejects malformed ASSETS and names the nested field", () => {
    expect(configError({ ...baseEnv(), ASSETS: "not json" })).toContain(
      "ASSETS: must be valid JSON",
    );
    expect(configError({ ...baseEnv(), ASSETS: "{}" })).toContain(
      "ASSETS: Invalid input: expected array",
    );
    expect(configError({ ...baseEnv(), ASSETS: "[]" })).toContain(
      "ASSETS: must contain at least one asset",
    );
    const invalid = configError({
      ...baseEnv(),
      ASSETS: JSON.stringify([{ code: "", contractId: "bad", decimals: 19 }]),
    });
    expect(invalid).toContain("ASSETS.0.code: must not be empty");
    expect(invalid).toContain("ASSETS.0.contractId: must be a valid Stellar contract ID");
    expect(invalid).toContain("ASSETS.0.decimals: must be between 0 and 18");
    const duplicate = configError({
      ...baseEnv(),
      ASSETS: JSON.stringify([asset(), asset()]),
    });
    expect(duplicate).toContain("ASSETS.1.code: duplicate asset code XLM");
  });

  it.each([
    ["PORT", "not-a-number", "PORT: must be a number"],
    ["PORT", "70000", "PORT: must be between 1 and 65535"],
    ["LOG_LEVEL", "verbose", "LOG_LEVEL: must be one of"],
    ["SESSION_TTL_HOURS", "0", "SESSION_TTL_HOURS: must be between 1 and 720"],
    ["ARTIFACT_MAX_BYTES", "0", "ARTIFACT_MAX_BYTES: must be between 1 and 104857600"],
    ["ARTIFACT_MAX_PER_TASK", "1001", "ARTIFACT_MAX_PER_TASK: must be between 1 and 1000"],
    [
      "ARTIFACT_ALLOWED_CONTENT_TYPES",
      "text/plain; charset=utf-8",
      "ARTIFACT_ALLOWED_CONTENT_TYPES: must be a comma-separated list",
    ],
    ["RUN_WORKER", "yes", "RUN_WORKER: must be 0 or 1"],
  ])("rejects invalid %s=%s", (field, value, expected) => {
    expect(configError({ ...baseEnv(), [field]: value })).toContain(expected);
  });

  it("loads SEP10_SERVER_SECRET from a chmod-600 file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agentflow-config-"));
    tempDirs.push(dir);
    const file = join(dir, "sep10.secret");
    const secret = Keypair.random().secret();
    await writeFile(file, `${secret}\n`);
    await chmod(file, 0o600);
    const env = baseEnv();
    delete env.SEP10_SERVER_SECRET;
    env.SEP10_SERVER_SECRET_FILE = file;
    expect(loadConfig(env).SEP10_SERVER_SECRET).toBe(secret);
  });

  it("names SEP10_SERVER_SECRET_FILE when the file is insecure or missing", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agentflow-config-"));
    tempDirs.push(dir);
    const file = join(dir, "sep10.secret");
    await writeFile(file, Keypair.random().secret());
    await chmod(file, 0o644);
    const insecureEnv = baseEnv();
    delete insecureEnv.SEP10_SERVER_SECRET;
    insecureEnv.SEP10_SERVER_SECRET_FILE = file;
    const insecure = configError(insecureEnv);
    expect(insecure).toContain("SEP10_SERVER_SECRET_FILE:");
    expect(insecure).toContain("chmod 600");

    const missingEnv = baseEnv();
    delete missingEnv.SEP10_SERVER_SECRET;
    missingEnv.SEP10_SERVER_SECRET_FILE = join(dir, "does-not-exist");
    expect(configError(missingEnv)).toContain("SEP10_SERVER_SECRET_FILE:");
  });

  it("requires a valid sponsor key only when sponsorship is enabled", () => {
    expect(loadConfig(baseEnv())).toMatchObject({
      SPONSOR_ENABLED: false,
      SPONSOR_MAX_FEE: 2_000_000,
    });
    const enabled = { ...baseEnv(), SPONSOR_ENABLED: "true" };
    expect(configError(enabled)).toContain("SPONSOR_SECRET: required when SPONSOR_ENABLED=true");

    const badKey = `S${"A".repeat(55)}`;
    const invalid = configError({ ...enabled, SPONSOR_SECRET: badKey });
    expect(invalid).toContain("SPONSOR_SECRET: must be a valid Stellar secret key");
    expect(invalid).not.toContain(badKey);
    expect(loadConfig({ ...enabled, SPONSOR_SECRET: Keypair.random().secret() })).toMatchObject({
      SPONSOR_ENABLED: true,
    });
  });

  it("stops API startup before touching the database when config is invalid", () => {
    const result = spawnSync(process.execPath, ["src/main.ts"], {
      cwd: API_DIR,
      env: {
        PATH: process.env.PATH ?? "",
        ...baseEnv(),
        DATABASE_URL: "not-a-url",
      },
      encoding: "utf8",
      timeout: 20_000,
    });
    expect(result.error).toBeUndefined();
    expect(result.status).not.toBe(0);
    expect(result.stderr).toContain("invalid configuration");
    expect(result.stderr).toContain("DATABASE_URL: must be a valid URL");
  });
});
