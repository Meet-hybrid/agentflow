import {
  hashJson,
  type PythonSpec,
  pythonOutputSchema,
  pythonSpecSchema,
} from "@agentflow/shared";
import { runPythonSandboxed } from "../python-sandbox.ts";
import { SandboxError } from "../sandbox.ts";
import type { EvaluationLimits, ExecutionResult, TaskExecutor } from "./index.ts";

export const pythonExecutor: TaskExecutor = {
  taskType: "python",
  id: "agentflow-reference/python@1",
  description: "runs Python code in an isolated Linux sandbox with resource limits",
  verifiedClaim: "ran the task code in the reference agent's operating-system sandbox",

  evaluate(spec, _limits: EvaluationLimits) {
    const parsed = pythonSpecSchema.safeParse(spec);
    if (!parsed.success) {
      return {
        accept: false,
        reasons: parsed.error.issues.map((issue) => `${issue.path.join(".")}: ${issue.message}`),
      };
    }
    return { accept: true, reasons: [] };
  },

  async execute(spec, { timeoutMs }): Promise<ExecutionResult> {
    const parsed: PythonSpec = pythonSpecSchema.parse(spec);
    const started = new Date();
    const output = pythonOutputSchema.parse(await runPythonSandboxed(parsed.code, { timeoutMs }));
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
    const parsed = pythonOutputSchema.safeParse(output);
    if (!parsed.success) throw new SandboxError("invalid_output", "invalid Python executor output");
    const lines = parsed.data.stdout.split(/\r?\n/).filter(Boolean).length;
    return `Python exited with code ${parsed.data.exitCode} and wrote ${lines} stdout lines`;
  },
};
