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
    expect(shared).toContain("runTextStats");
    expect(shared).toContain("TODO");
    expect(shared).toContain("export const textStatsTaskType");
    const index = await readFile(join(root, "packages/shared/src/index.ts"), "utf8");
    expect(index).toContain('export * from "./text-stats.ts";');

    // The generated files type-check, and so do the API and agent, unedited.
    const tsc = join(root, "node_modules/.bin/tsc");
    await exec(tsc, ["-p", "packages/shared/tsconfig.json"], { cwd: root });
    await Promise.all(
      ["agents/reference-agent", "apps/api"].map((pkg) =>
        exec(tsc, ["-p", `${pkg}/tsconfig.json`], { cwd: root }),
      ),
    );

    // And the generated placeholder test passes.
    const vitest = join(root, "node_modules/.bin/vitest");
    const { stdout } = await exec(vitest, ["run", "test/text-stats.test.ts"], {
      cwd: join(root, "packages/shared"),
    });
    expect(stdout).toContain("2 passed");
  }, 180_000);

  it("registers the type for the shared schemas and the agent", async () => {
    const check = `
      import { capabilitySchema, taskSpecSchema, taskTypes } from "@agentflow/shared";
      import { createExecutors } from "./src/executors/index.ts";
      const spec = { type: "text-stats", version: 1, input: "x" };
      console.log(JSON.stringify({
        spec: taskSpecSchema.safeParse(spec).success,
        unknownVersion: taskSpecSchema.safeParse({ ...spec, version: 2 }).success,
        capability: capabilitySchema.safeParse({ taskType: "text-stats" }).success,
        registered: taskTypes.names().filter((name) => name === "text-stats").length,
        accepts: createExecutors()["text-stats"]?.evaluate(spec, {}).accept,
      }));`;
    const { stdout } = await exec(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", "--input-type=module", "--eval", check],
      { cwd: join(root, "agents/reference-agent") },
    );
    expect(JSON.parse(stdout)).toEqual({
      spec: true,
      unknownVersion: false,
      capability: true,
      registered: 1,
      accepts: true,
    });
  }, 60_000);

  it("refuses a name that already exists and changes nothing", async () => {
    const registryPath = join(root, "packages/shared/src/registry.ts");
    const before = await readFile(registryPath, "utf8");
    const existing = await runScaffold("csv-aggregate");
    expect(existing.code).not.toBe(0);
    expect(existing.stderr).toContain("already exists");

    const again = await runScaffold("text-stats");
    expect(again.code).not.toBe(0);
    expect(again.stderr).toContain("already exists");
    expect(await readFile(registryPath, "utf8")).toBe(before);
  }, 60_000);

  it("refuses an invalid name", async () => {
    const result = await runScaffold("Text Stats!");
    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain("invalid task type name");
  }, 60_000);
});
