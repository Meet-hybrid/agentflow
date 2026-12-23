/**
 * Multi-language task type (`code-task`) supporting Go and Rust in addition to
 * JavaScript and Python.
 */
import { z } from "zod";

export const CODE_TASK = "code-task" as const;
export const SUPPORTED_TASK_LANGUAGES = ["javascript", "python", "go", "rust"] as const;
export type TaskLanguage = (typeof SUPPORTED_TASK_LANGUAGES)[number];

export const codeTaskTestCaseSchema = z.object({
  name: z.string().trim().min(1).max(120),
  stdin: z.string().max(16_384).default(""),
  expectedStdout: z.string().max(16_384),
});
export type CodeTaskTestCase = z.infer<typeof codeTaskTestCaseSchema>;

export const codeTaskSpecSchema = z.object({
  type: z.literal(CODE_TASK),
  version: z.literal(1).default(1),
  language: z.enum(SUPPORTED_TASK_LANGUAGES),
  prompt: z.string().trim().min(1).max(4000),
  entrypoint: z.string().trim().min(1).max(120).default("main"),
  tests: z.array(codeTaskTestCaseSchema).min(1).max(20),
});
export type CodeTaskSpec = z.infer<typeof codeTaskSpecSchema>;

export const codeTaskOutputSchema = z.object({
  language: z.enum(SUPPORTED_TASK_LANGUAGES),
  code: z.string().min(1).max(65_536),
  stdout: z.string().max(65_536).default(""),
  exitCode: z.number().int().default(0),
});
export type CodeTaskOutput = z.infer<typeof codeTaskOutputSchema>;

/**
 * Detects a task's programming language from an explicit field, filename
 * extension, or source-code heuristics.
 */
export function detectTaskLanguage(input: {
  language?: string;
  filename?: string;
  code?: string;
}): TaskLanguage | null {
  if (input.language) {
    const normalized = input.language.trim().toLowerCase();
    if (normalized === "js" || normalized === "ts" || normalized === "javascript") {
      return "javascript";
    }
    if (normalized === "py" || normalized === "python") return "python";
    if (normalized === "go" || normalized === "golang") return "go";
    if (normalized === "rs" || normalized === "rust") return "rust";
  }

  if (input.filename) {
    const lower = input.filename.trim().toLowerCase();
    if (lower.endsWith(".js") || lower.endsWith(".mjs") || lower.endsWith(".ts")) {
      return "javascript";
    }
    if (lower.endsWith(".py")) return "python";
    if (lower.endsWith(".go")) return "go";
    if (lower.endsWith(".rs")) return "rust";
  }

  if (input.code) {
    if (/\bpackage\s+main\b/.test(input.code) || /\bfunc\s+main\s*\(/.test(input.code)) {
      return "go";
    }
    if (/\bfn\s+main\s*\(/.test(input.code)) {
      return "rust";
    }
    if (/^\s*def\s+\w+\(/m.test(input.code)) {
      return "python";
    }
  }

  return null;
}
