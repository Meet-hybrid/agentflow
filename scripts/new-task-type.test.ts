/**
 * Runs `pnpm new-task-type` (scripts/new-task-type.ts) in a temporary copy
 * of the workspace and checks the generated scaffold type-checks.
 */
import { execFile } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const exec = promisify(execFile);
const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = join(REPO, "scripts/new-task-type.ts");

/** Workspace packages whose sources the generated files must type-check in. */
const PACKAGES = ["packages/shared", "packages/stellar", "apps/api", "agents/reference-agent"];
/** Workspace links recreated inside the copy so imports resolve to the copy. */
const WORKSPACE_LINKS: Record<string, string> = {
  "@agentflow/shared": "packages/shared",
  "@agentflow/stellar": "packages/stellar",
};

let root: string;

async function copyPackage(pkg: string) {
  await cp(join(REPO, pkg), join(root, pkg), {
    recursive: true,
    dereference: false,
    filter: (src) => !src.includes(`${pkg}/node_modules`),
  });
  // Recreate node_modules: workspace links point at the copy, everything
  // else at the installed originals.
  const { readdir } = await import("node:fs/promises");
  const entries = await readdir(join(REPO, pkg, "node_modules")).catch(() => [] as string[]);
  for (const entry of entries) {
    const names = entry.startsWith("@")
      ? (await readdir(join(REPO, pkg, "node_modules", entry))).map((n) => `${entry}/${n}`)
      : [entry];
    for (const name of names) {
      const dest = join(root, pkg, "node_modules", name);
      await mkdir(dirname(dest), { recursive: true });
      const workspace = WORKSPACE_LINKS[name];
      await symlink(
        workspace ? join(root, workspace) : await realpath(join(REPO, pkg, "node_modules", name)),
        dest,
      );
    }
  }
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), "agentflow-new-task-type-"));
  await cp(join(REPO, "tsconfig.base.json"), join(root, "tsconfig.base.json"));
  await cp(join(REPO, "package.json"), join(root, "package.json"));
  await mkdir(join(root, "scripts"), { recursive: true });
  await cp(SCRIPT, join(root, "scripts/new-task-type.ts"));
  for (const pkg of PACKAGES) await copyPackage(pkg);
  await symlink(join(REPO, "node_modules"), join(root, "node_modules"));
});

afterAll(async () => {
  await rm(root, { recursive: true, force: true });
});

async function runScaffold(name: string) {
  try {
    const { stdout, stderr } = await exec(process.execPath, [
      join(root, "scripts/new-task-type.ts"),
      name,
      "--root",
      root,
    ]);
    return { code: 0, stdout, stderr };
  } catch (e) {
    const err = e as { code?: number; stdout?: string; stderr?: string };
    return { code: err.code ?? 1, stdout: err.stdout ?? "", stderr: err.stderr ?? "" };
  }
}

describe("pnpm new-task-type", () => {
  it("generates the scaffold with TODOs and the result type-checks", async () => {
    const result = await runScaffold("text-stats");
    expect(result.code, result.stderr).toBe(0);
    expect(result.stdout).toContain("packages/shared/src/text-stats.ts");
    expect(result.stdout).toContain("Next steps:");

    const shared = await readFile(join(root, "packages/shared/src/text-stats.ts"), "utf8");
    expect(shared).toContain("textStatsSpecSchema");
    expect(shared).toContain("textStatsTaskTypeV1");
    expect(shared).toContain("runTextStats");
    expect(shared).toContain("TODO");
    const executor = await readFile(
      join(root, "agents/reference-agent/src/executors/text-stats.ts"),
      "utf8",
    );
    expect(executor).toContain("textStatsExecutor");
    expect(executor).toContain("TODO");
    const index = await readFile(join(root, "packages/shared/src/index.ts"), "utf8");
    expect(index).toContain('export * from "./text-stats.ts";');
    const registry = await readFile(join(root, "packages/shared/src/registry.ts"), "utf8");
    expect(registry).toContain('import { textStatsTaskTypeV1 } from "./text-stats.ts";');
    expect(registry).toContain("taskTypeRegistry.register(textStatsTaskTypeV1);");

    // The generated files type-check across shared, API, and reference-agent
    // without editing any switch statements.
    const tsc = join(root, "node_modules/.bin/tsc");
    await exec(tsc, ["-p", "packages/shared/tsconfig.json"], { cwd: root });
    await exec(tsc, ["-p", "apps/api/tsconfig.json"], { cwd: root });
    await exec(tsc, ["-p", "agents/reference-agent/tsconfig.json"], { cwd: root });

    // And the generated placeholder test passes.
    const vitest = join(root, "node_modules/.bin/vitest");
    const { stdout } = await exec(vitest, ["run", "test/text-stats.test.ts"], {
      cwd: join(root, "packages/shared"),
    });
    expect(stdout).toContain("3 passed");
  }, 120_000);

  it("refuses a name that already exists", async () => {
    const existing = await runScaffold("csv-aggregate");
    expect(existing.code).not.toBe(0);
    expect(existing.stderr).toContain("already exists");

    const again = await runScaffold("text-stats");
    expect(again.code).not.toBe(0);
    expect(again.stderr).toContain("already exists");
  }, 60_000);

  it("refuses an invalid name", async () => {
    const result = await runScaffold("Text Stats!");
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("invalid task type name");
  }, 60_000);
});
