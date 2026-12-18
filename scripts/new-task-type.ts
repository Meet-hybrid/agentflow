#!/usr/bin/env node
/**
 * Scaffolds a new task type:
 *
 *   pnpm new-task-type <name>          # e.g. pnpm new-task-type text-stats
 *
 * Generates the shared spec/output schemas and checker stub, its test, and
 * the reference-agent executor stub, each with TODOs where the real logic
 * goes, and exports the new module from @agentflow/shared. It deliberately
 * does not wire the type into the API or the agent: follow
 * docs/development/adding-a-task-type.md for the registration steps (the
 * command prints them too). Refuses a name that already exists.
 */
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const NAME_PATTERN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

export interface ScaffoldResult {
  /** Repository-relative paths created or updated. */
  files: string[];
  /** Registration steps still to do by hand. */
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

function executorModule(name: string): string {
  const Name = pascal(name);
  const nameCamel = camel(name);
  return `/**
 * Reference-agent executor for \`${name}\`.
 *
 * TODO register it in createExecutors (./index.ts) once the capability
 * schema knows the type, and add the capability to the agent's
 * registration so discovery picks the tasks up.
 */
import { hashJson, run${Name}, ${nameCamel}SpecSchema } from "@agentflow/shared";
import type { TaskExecutor } from "./index.ts";

export const ${nameCamel}Executor: TaskExecutor = {
  taskType: "${name}",
  id: "agentflow-reference/${name}@1",
  // TODO say how the executor works; this goes in the application message.
  description: "TODO describe the ${name} executor",
  verifiedClaim: "matches the platform's deterministic recomputation",

  evaluate(spec) {
    const parsed = ${nameCamel}SpecSchema.safeParse(spec);
    if (!parsed.success) {
      return {
        accept: false,
        reasons: parsed.error.issues.map((i) => \`\${i.path.join(".")}: \${i.message}\`),
      };
    }
    // TODO add operator limits (input size, duration) as reasons here.
    return { accept: true, reasons: [] };
  },

  async execute(spec) {
    const parsed = ${nameCamel}SpecSchema.parse(spec);
    const started = new Date();
    // TODO if the work is heavy or runs untrusted input, run it in the
    // sandbox (see csv-aggregate-entry.ts) instead of in-process.
    const output = run${Name}(parsed);
    const finished = new Date();
    return {
      output,
      evidence: {
        executor: this.id,
        specSha256: await hashJson(parsed),
        outputSha256: await hashJson(output),
        startedAt: started.toISOString(),
        finishedAt: finished.toISOString(),
        durationMs: finished.getTime() - started.getTime(),
      },
    };
  },

  summarize(output) {
    void output;
    // TODO one line about the result, for the task's run log.
    return "TODO summarise the ${name} result";
  },
};
`;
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
    {
      path: `agents/reference-agent/src/executors/${name}.ts`,
      content: executorModule(name),
    },
  ];
  const indexPath = "packages/shared/src/index.ts";
  const schemasPath = "packages/shared/src/schemas.ts";

  // Refuse a name that already exists, before writing anything: a
  // registered type, a module/test/executor file, or an export.
  const schemas = await readFile(join(root, schemasPath), "utf8").catch(() => "");
  const taskTypes = /TASK_TYPES = \[([^\]]*)\]/.exec(schemas)?.[1] ?? "";
  if (taskTypes.includes(`"${name}"`)) {
    throw new Error(`task type ${name} already exists in TASK_TYPES (${schemasPath})`);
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

  for (const target of targets) {
    await mkdir(dirname(join(root, target.path)), { recursive: true });
    await writeFile(join(root, target.path), target.content, { flag: "wx" });
  }
  // Export the new module from @agentflow/shared, keeping the list sorted.
  const lines = index.trimEnd().split("\n");
  const at = lines.findIndex((line) => line > exportLine);
  lines.splice(at === -1 ? lines.length : at, 0, exportLine);
  await writeFile(join(root, indexPath), `${lines.join("\n")}\n`);

  return {
    files: [...targets.map((t) => t.path), indexPath],
    nextSteps: [
      `Implement the spec/output schemas and run${pascal(name)} in packages/shared/src/${name}.ts, with real tests in packages/shared/test/${name}.test.ts.`,
      `Register the type in packages/shared/src/schemas.ts: TASK_TYPES, capabilitySchema, taskSpecSchema and OUTPUT_SCHEMAS.`,
      "Teach the API in apps/api/src/services/tasks.ts: validate the spec is executable in createTask, and add a verify() branch for the type.",
      `Register ${camel(name)}Executor in createExecutors (agents/reference-agent/src/executors/index.ts) and add the capability to the agent's registration.`,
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
