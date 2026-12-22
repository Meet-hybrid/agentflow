/**
 * Sandboxed entry point for the js-function local test runner. Reads
 * `{spec, code, limits}` on stdin and writes `{ok, result}` or
 * `{ok: false, error}` on stdout so it can run in a container sandbox.
 */
import { jsFunctionSpecSchema } from "@agentflow/shared";
import { type RunnerLimits, runJsFunctionTests } from "@agentflow/shared/js-function-runner";

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  input += c;
});
process.stdin.on("end", async () => {
  try {
    const parsed = JSON.parse(input) as {
      spec: unknown;
      code: string;
      limits?: RunnerLimits;
    };
    const spec = jsFunctionSpecSchema.parse(parsed.spec);
    const result = await runJsFunctionTests(spec, parsed.code, parsed.limits);
    process.stdout.write(JSON.stringify({ ok: true, result }));
  } catch (e) {
    process.stdout.write(
      JSON.stringify({ ok: false, error: e instanceof Error ? e.message : String(e) }),
    );
  }
});
