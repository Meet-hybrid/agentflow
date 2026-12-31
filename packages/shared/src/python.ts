import { z } from "zod";

export const PYTHON = "python" as const;

export const pythonSpecSchema = z.object({
  type: z.literal(PYTHON),
  version: z.literal(1),
  code: z.string().min(1).max(64_000),
});

export const pythonOutputSchema = z.object({
  stdout: z.string().max(1_048_576),
  stderr: z.string().max(1_048_576),
  exitCode: z.number().int().min(0).max(255),
});

export type PythonSpec = z.infer<typeof pythonSpecSchema>;
export type PythonOutput = z.infer<typeof pythonOutputSchema>;
