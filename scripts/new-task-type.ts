#!/usr/bin/env node
/**
 * Scaffolds a new task type and registers it:
 *
 *   pnpm new-task-type <name>          # e.g. pnpm new-task-type text-stats
 *
 * Generates the shared module (spec/output schemas, a checker stub and the
 * task type definition), its test and its conformance cases, then adds the
 * definition to packages/shared/src/registry.ts. The shared schemas, the API
 * and the reference agent read the registry, so there is nothing else to wire
 * up. Refuses a name that already exists, so running it twice is safe.
 */
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const NAME_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

export interface ScaffoldResult {
  /** Repository-relative paths created or updated. */
  files: string[];
  /** What is left to do by hand. */
  nextSteps: string[];
}

const pascal = (name: string) =>
  name
    .split("-")
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join("");
const camel = (name: string) => {
  const p = pascal(name);
  return p.charAt(0).toLowerCase() + p.slice(1);
};
const constant = (name: string) => name.replaceAll("-", "_").toUpperCase();

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

function sharedModule(name: string): string {
  const Name = pascal(name);
  const nameCamel = camel(name);
  const NAME = constant(name);
  return `/**
 * \`${name}\`: TODO describe the task type, its input and its output.
 *
 * The checker (\`run${Name}\`) is the heart of a task type: the API re-runs
 * it on every submission and compares output hashes, so it must be
 * deterministic (same spec, same output, on every machine) and bounded
 * (input caps in the schema below, no I/O, no clock, no randomness).
 * See docs/development/adding-a-task-type.md.
 */
import { z } from "zod";
import { TaskInputError } from "./csv-aggregate.ts";
import { defineRecomputedTaskType, RECOMPUTE_EXECUTOR } from "./task-type.ts";

export const ${NAME} = "${name}" as const;
// TODO set a spec size cap that keeps checking fast and memory small.
export const MAX_${NAME}_SPEC_BYTES = 64 * 1024;

export const ${nameCamel}SpecSchema = z
  .object({
    type: z.literal(${NAME}),
    version: z.literal(1),
    // TODO replace with the real input fields, each with explicit bounds
    // (string lengths, array lengths, numeric ranges).
    input: z.string().min(1),
  })
  .refine(
    (spec) => new TextEncoder().encode(JSON.stringify(spec)).length <= MAX_${NAME}_SPEC_BYTES,
    { message: \`specification must be at most \${MAX_${NAME}_SPEC_BYTES / 1024} KiB\` },
  );
export type ${Name}Spec = z.infer<typeof ${nameCamel}SpecSchema>;

export const ${nameCamel}OutputSchema = z.object({
  // TODO replace with the real output fields, with size limits: the API
  // stores and hashes whatever passes this schema.
  result: z.string().max(10_000),
});
export type ${Name}Output = z.infer<typeof ${nameCamel}OutputSchema>;

/**
 * Deterministic checker: computes the expected output for a spec.
 * TODO implement it. Throw TaskInputError for input that can never
 * succeed; never read the clock, randomness, the network or the
 * environment, and keep time and memory proportional to the capped input.
 */
export function run${Name}(spec: ${Name}Spec): ${Name}Output {
  void spec;
  throw new TaskInputError("TODO: implement the ${name} checker");
}

export const ${nameCamel}TaskType = defineRecomputedTaskType({
  name: ${NAME},
  version: 1,
  specSchema: ${nameCamel}SpecSchema,
  outputSchema: ${nameCamel}OutputSchema,
  // TODO add per-agent limits here if the type has a natural one.
  capabilitySchema: z.object({ taskType: z.literal(${NAME}) }),
  compute: run${Name},
  // TODO set to false only if no input can make the checker slow.
  isolated: true,
  // Runs \`compute\` in the agent's sandbox. Name another executor from
  // agents/reference-agent/src/executors/index.ts if the work needs one.
  executorKey: RECOMPUTE_EXECUTOR,
});
`;
}

function sharedTest(name: string): string {
  const Name = pascal(name);
  const nameCamel = camel(name);
  return `import { describe, expect, it } from "vitest";
import { run${Name}, ${nameCamel}SpecSchema } from "../src/${name}.ts";

// TODO replace these placeholders with real cases: a worked example with
// the exact expected output, boundary inputs at every cap in the schema,
// and invalid inputs the checker must reject with TaskInputError.
describe("${name}", () => {
  it("parses a minimal spec and rejects a wrong type", () => {
    expect(
      ${nameCamel}SpecSchema.parse({ type: "${name}", version: 1, input: "x" }),
    ).toMatchObject({ type: "${name}" });
    expect(() =>
      ${nameCamel}SpecSchema.parse({ type: "other", version: 1, input: "x" }),
    ).toThrow();
  });

  it("checker is not implemented yet", () => {
    expect(() => run${Name}({ type: "${name}", version: 1, input: "x" })).toThrow(/TODO/);
  });
});
`;
}

function conformanceCases(name: string): string {
  const nameCamel = camel(name);
  return `import type { ConformanceCases } from "./cases.ts";

// TODO replace these with real cases once the checker works: typical and
// boundary inputs with their exact output, a wrong output, and hostile input.
// The conformance test fails until they pass.
const spec = { type: "${name}", version: 1, input: "x" };

export const ${nameCamel}Cases: ConformanceCases = {
  accepted: [{ name: "TODO a worked example", spec, output: { result: "TODO" } }],
  mismatched: [{ name: "TODO a wrong output", spec, output: { result: "wrong" } }],
  rejectedSpecs: [{ name: "empty input", value: { ...spec, input: "" } }],
  rejectedOutputs: [{ name: "missing result", value: {} }],
};
`;
}

/** Inserts `line` in order among the lines of `lines` that match `pattern`. */
function insertSorted(lines: string[], line: string, pattern: RegExp): void {
  const matches = lines.flatMap((text, i) => (pattern.test(text) ? [i] : []));
  const last = matches.at(-1);
  if (last === undefined) throw new Error(`no line matches ${pattern}`);
  // Compare by module path, which is how the imports are sorted.
  const path = (text: string) => /"([^"]+)"/.exec(text)?.[1] ?? "";
  const before = matches.find((i) => path(lines[i] as string) > path(line));
  lines.splice(before ?? last + 1, 0, line);
}

/** Adds an import and an entry before the list's closing bracket. */
function register(source: string, importLine: string, entry: string, listStart: RegExp): string {
  const lines = source.trimEnd().split("\n");
  insertSorted(lines, importLine, /^import (type )?\{.*\} from "\.\//);
  const start = lines.findIndex((line) => listStart.test(line));
  const end = lines.findIndex((line, i) => i > start && /^[\]}]/.test(line));
  if (start === -1 || end === -1) throw new Error(`no list matches ${listStart}`);
  lines.splice(end, 0, entry);
  return `${lines.join("\n")}\n`;
}

/**
 * Creates the scaffold for `name` under repository root `root`.
 * Throws with a clear message when the name is invalid or already exists;
 * in that case nothing is written.
 */
export async function scaffoldTaskType(name: string, root: string): Promise<ScaffoldResult> {
  if (!NAME_PATTERN.test(name)) {
    throw new Error(
      `invalid task type name ${JSON.stringify(name)}: use lowercase words joined by hyphens, like csv-aggregate`,
    );
  }

  const targets: { path: string; content: string }[] = [
    { path: `packages/shared/src/${name}.ts`, content: sharedModule(name) },
    { path: `packages/shared/test/${name}.test.ts`, content: sharedTest(name) },
    { path: `packages/shared/test/conformance/${name}.ts`, content: conformanceCases(name) },
  ];
  const indexPath = "packages/shared/src/index.ts";
  const registryPath = "packages/shared/src/registry.ts";
  const casesPath = "packages/shared/test/conformance/index.ts";

  // Refuse a name that already exists, before writing anything: a
  // registered type, a module/test/executor file, or an export.
  const registry = await readFile(join(root, registryPath), "utf8");
  const cases = await readFile(join(root, casesPath), "utf8");
  if (registry.includes(`"./${name}.ts"`)) {
    throw new Error(`task type ${name} already exists in ${registryPath}`);
  }
  for (const target of targets) {
    if (await exists(join(root, target.path))) {
      throw new Error(`task type ${name} already exists: ${target.path} is already there`);
    }
  }
  const index = await readFile(join(root, indexPath), "utf8");
  const exportLine = `export * from "./${name}.ts";`;
  if (index.includes(exportLine)) {
    throw new Error(`task type ${name} already exists: ${indexPath} already exports it`);
  }

  // Work out every edit before writing, so an unexpected file leaves no half scaffold.
  const definition = `${camel(name)}TaskType`;
  const registered = register(
    registry,
    `import { ${definition} } from "./${name}.ts";`,
    `  ${definition},`,
    /^const DEFINITIONS = \[/,
  );
  const withCases = register(
    cases,
    `import { ${camel(name)}Cases } from "./${name}.ts";`,
    `  "${name}@1": ${camel(name)}Cases,`,
    /^export const CASES/,
  );

  for (const target of targets) {
    await mkdir(dirname(join(root, target.path)), { recursive: true });
    await writeFile(join(root, target.path), target.content, { flag: "wx" });
  }
  await writeFile(join(root, registryPath), registered);
  await writeFile(join(root, casesPath), withCases);
  // Export the new module from @agentflow/shared, keeping the list sorted.
  const lines = index.trimEnd().split("\n");
  const at = lines.findIndex((line) => line > exportLine);
  lines.splice(at === -1 ? lines.length : at, 0, exportLine);
  await writeFile(join(root, indexPath), `${lines.join("\n")}\n`);

  return {
    files: [...targets.map((t) => t.path), registryPath, casesPath, indexPath],
    nextSteps: [
      `Implement the schemas and run${pascal(name)} in packages/shared/src/${name}.ts, with real tests in packages/shared/test/${name}.test.ts.`,
      `Fill in packages/shared/test/conformance/${name}.ts. The conformance test fails until the checker passes it.`,
      "Follow docs/development/adding-a-task-type.md for the full checklist, including what makes a checker safe.",
    ],
  };
}

async function main(argv: string[]): Promise<number> {
  const args = [...argv];
  let root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const rootAt = args.indexOf("--root");
  if (rootAt !== -1) {
    const value = args[rootAt + 1];
    if (!value) {
      console.error("usage: pnpm new-task-type <name> [--root <dir>]");
      return 2;
    }
    root = resolve(value);
    args.splice(rootAt, 2);
  }
  const [name] = args;
  if (!name || args.length > 1) {
    console.error("usage: pnpm new-task-type <name>");
    return 2;
  }
  try {
    const result = await scaffoldTaskType(name, root);
    console.log(`Created the ${name} scaffold:`);
    for (const file of result.files) console.log(`  ${file}`);
    console.log("\nNext steps:");
    result.nextSteps.forEach((step, i) => {
      console.log(`  ${i + 1}. ${step}`);
    });
    return 0;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await main(process.argv.slice(2));
}
