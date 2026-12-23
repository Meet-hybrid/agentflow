import { z } from "zod";

export const CODE_EXEC = "code-exec" as const;

export const SUPPORTED_TASK_LANGUAGES = ["javascript", "python", "go", "rust"] as const;
export type TaskLanguage = (typeof SUPPORTED_TASK_LANGUAGES)[number];

export const MAX_SOURCE_BYTES = 64 * 1024;

export const codeExecSpecSchema = z.object({
  type: z.literal(CODE_EXEC),
  language: z.enum(SUPPORTED_TASK_LANGUAGES).optional(),
  source: z.string().min(1).max(MAX_SOURCE_BYTES),
  entryFunction: z.string().trim().min(1).max(120).optional(),
  stdin: z.string().max(16 * 1024).default(""),
  expectedStdout: z.string().max(64 * 1024).optional(),
  limits: z
    .object({
      timeoutMs: z.number().int().min(100).max(30_000).default(5000),
      memoryMb: z.number().int().min(32).max(512).default(128),
      allowNetwork: z.literal(false).default(false),
    })
    .default({ timeoutMs: 5000, memoryMb: 128, allowNetwork: false }),
});

export type CodeExecSpec = z.infer<typeof codeExecSpecSchema>;

export const codeExecOutputSchema = z.object({
  language: z.enum(SUPPORTED_TASK_LANGUAGES),
  stdout: z.string().max(1024 * 1024),
  stderr: z.string().max(256 * 1024).default(""),
  exitCode: z.number().int(),
  timedOut: z.boolean().default(false),
});

export type CodeExecOutput = z.infer<typeof codeExecOutputSchema>;

/** Detects Go, Rust, Python, or JavaScript from source text when language is omitted. */
export function detectTaskLanguage(source: string): TaskLanguage {
  const trimmed = source.trim();
  if (/\bpackage\s+main\b/.test(trimmed) || /\bfunc\s+main\s*\(/.test(trimmed)) {
    return "go";
  }
  if (/\bfn\s+main\s*\(/.test(trimmed) || /\bprintln!\s*\(/.test(trimmed)) {
    return "rust";
  }
  if (/^\s*def\s+\w+\s*\(/m.test(trimmed) || /\bprint\s*\(/.test(trimmed)) {
    return "python";
  }
  return "javascript";
}
