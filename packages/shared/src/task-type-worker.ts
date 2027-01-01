import { taskTypes } from "./registry.ts";
import { computeOutput } from "./task-type.ts";

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (c) => {
  input += c;
});
process.stdin.on("end", () => {
  const reply = (value: unknown) => process.stdout.write(JSON.stringify(value));
  try {
    const { spec } = JSON.parse(input) as { spec: unknown };
    const definition = taskTypes.forSpec(spec);
    if (!definition) throw new Error("unsupported task type or version");
    const computed = computeOutput(definition, definition.specSchema.parse(spec));
    reply(computed.ok ? { ok: true, result: { output: computed.output } } : computed);
  } catch (e) {
    reply({ ok: false, error: e instanceof Error ? e.message : String(e) });
  }
});
