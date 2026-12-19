#!/usr/bin/env node
/**
 * Scaffolds a new task type:
 *
 *   pnpm new-task-type <name>          # e.g. pnpm new-task-type text-stats
 *
 * Generates the shared spec/output/capability schemas, checker stub, and
 * versioned `TaskTypeDefinition` (`v1`), registers it in the shared task-type
 * registry, exports the module from `@agentflow/shared`, and generates the
 * shared test and reference-agent executor stub. Refuses a name that already
 * exists.
 */
import { realpathSync } from "node:fs";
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
import { hashJson } from "./digest.ts";
import type { TaskTypeDefinition } from "./registry.ts";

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

export const ${nameCamel}CapabilitySchema = z.object({
  taskType: z.literal(${NAME}),
});
export type ${Name}Capability = z.infer<typeof ${nameCamel}CapabilitySchema>;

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

/** Registered v1 task-type definition for \`${name}\`. */
export const ${nameCamel}TaskTypeV1: TaskTypeDefinition<
  ${Name}Spec,
  ${Name}Output,
  ${Name}Capability
> = {
  name: ${NAME},
  version: 1,
  specSchema: ${nameCamel}SpecSchema,
  outputSchema: ${nameCamel}OutputSchema,
  capabilitySchema: ${nameCamel}CapabilitySchema,
  executorKey: ${NAME},
  validateExecutable(spec) {
    run${Name}(spec);
  },
  async verify({ spec, outputSha256 }) {
    const started = Date.now();
    try {
      const expected = run${Name}(spec);
      const expectedOutputSha256 = await hashJson(expected);
      return {
        method: "deterministic-recompute",
        matches: expectedOutputSha256 === outputSha256,
        expectedOutputSha256,
        outputSha256,
        durationMs: Date.now() - started,
      };
    } catch (e) {
      return {
        method: "deterministic-recompute",
        matches: false,
        error: (e as Error).message,
        outputSha256,
        durationMs: Date.now() - started,
      };
    }
  },
};
`;
}

function sharedTest(name: string): string {
  const Name = pascal(name);
  const nameCamel = camel(name);
  return `import { describe, expect, it } from "vitest";
import { getTaskType } from "../src/registry.ts";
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

  it("is registered in the versioned task-type registry", () => {
    const def = getTaskType("${name}", 1);
    expect(def?.name).toBe("${name}");
    expect(def?.version).toBe(1);
    expect(def?.executorKey).toBe("${name}");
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
  const registryPath = "packages/shared/src/registry.ts";
  const nameCamel = camel(name);
  const definitionSymbol = `${nameCamel}TaskTypeV1`;

  // Refuse a name that already exists, before writing anything: a
  // registered type, a module/test/executor file, or an export.
  const registry = await readFile(join(root, registryPath), "utf8");
  const importLine = `import { ${definitionSymbol} } from "./${name}.ts";`;
  const registerLine = `taskTypeRegistry.register(${definitionSymbol});`;
  if (
    registry.includes(`name: "${name}"`) ||
    registry.includes(importLine) ||
    registry.includes(registerLine)
  ) {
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

  for (const target of targets) {
    await mkdir(dirname(join(root, target.path)), { recursive: true });
    await writeFile(join(root, target.path), target.content, { flag: "wx" });
  }
  // Export the new module from @agentflow/shared, keeping the list sorted.
  const lines = index.trimEnd().split("\n");
  const at = lines.findIndex((line) => line > exportLine);
  lines.splice(at === -1 ? lines.length : at, 0, exportLine);
  await writeFile(join(root, indexPath), `${lines.join("\n")}\n`);

  // Register the v1 TaskTypeDefinition in packages/shared/src/registry.ts so
  // shared schemas, API validation/verification, OpenAPI discovery, and
  // reference-agent executor lookup pick it up automatically.
  const registryLines = registry.trimEnd().split("\n");
  const patternLine = registryLines.findIndex((line) =>
    line.startsWith("export const TASK_TYPE_NAME_PATTERN"),
  );
  if (patternLine === -1) {
    throw new Error(`could not find import insertion point in ${registryPath}`);
  }
  const importAt =
    patternLine > 0 && registryLines[patternLine - 1] === "" ? patternLine - 1 : patternLine;
  registryLines.splice(importAt, 0, importLine);

  let lastRegisterLine = -1;
  for (let i = 0; i < registryLines.length; i++) {
    if (registryLines[i].startsWith("taskTypeRegistry.register(")) {
      lastRegisterLine = i;
    }
  }
  if (lastRegisterLine === -1) {
    throw new Error(`could not find taskTypeRegistry.register() calls in ${registryPath}`);
  }
  registryLines.splice(lastRegisterLine + 1, 0, registerLine);
  await writeFile(join(root, registryPath), `${registryLines.join("\n")}\n`);

  return {
    files: [...targets.map((t) => t.path), indexPath, registryPath],
    nextSteps: [
      `Implement the spec/output/capability schemas and run${pascal(name)} (or custom verify) in packages/shared/src/${name}.ts, with real tests in packages/shared/test/${name}.test.ts.`,
      `Register ${nameCamel}Executor in createExecutors (agents/reference-agent/src/executors/index.ts) under executorKey "${name}" and add the capability to the agent's registration.`,
      "Run the shared conformance suite (pnpm --filter @agentflow/shared test) and follow docs/development/adding-a-task-type.md for the full checklist, including what makes a checker safe.",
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

if (
  process.argv[1] &&
  realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))
) {
  process.exitCode = await main(process.argv.slice(2));
}
