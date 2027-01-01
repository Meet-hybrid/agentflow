import { z } from "zod";
import { defineTaskType, verifyFormatOnly } from "./task-type.ts";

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

export const pythonTaskType = defineTaskType({
  name: PYTHON,
  version: 1,
  specSchema: pythonSpecSchema,
  outputSchema: pythonOutputSchema,
  capabilitySchema: z.object({ taskType: z.literal(PYTHON) }),
  verify: verifyFormatOnly,
  executorKey: PYTHON,
});
