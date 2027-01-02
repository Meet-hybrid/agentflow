import {
  type CsvAggregateSpec,
  hashJson,
  runCsvAggregate,
  type TaskTypeDefinition,
  taskTypes,
} from "@agentflow/shared";
import { describe, expect, it } from "vitest";
import { createExecutors } from "../src/executors/index.ts";
import { recomputeExecutor } from "../src/executors/recompute.ts";

const registryWith = (definition: TaskTypeDefinition) => ({
  names: () => [definition.name],
  latest: () => definition,
});
const csv = taskTypes.get("csv-aggregate") as TaskTypeDefinition;
const spec: CsvAggregateSpec = {
  type: "csv-aggregate",
  version: 1,
  csv: "k,v\na,1\na,2\n",
  groupBy: "k",
  metrics: [{ column: "v", op: "sum" }],
  decimals: 0,
};

describe("executor lookup through the registry", () => {
  it("has an executor for every type that names one, and js-function only with a writer", () => {
    const expected = taskTypes.names().filter((name) => taskTypes.latest(name)?.executorKey);
    const writer = {
      model: "test",
      start: () => {
        throw new Error("not used");
      },
    };
    expect(Object.keys(createExecutors({ writer }))).toEqual(expected);
    expect(Object.keys(createExecutors())).toEqual(expected.filter((n) => n !== "js-function"));
    expect(createExecutors()["rubric-review"]).toBeUndefined();
  });

  it("stops at startup when a type names an executor that does not exist", () => {
    const registry = registryWith({ ...csv, executorKey: "missing" });
    expect(() => createExecutors({}, registry)).toThrow('unknown executor "missing"');
  });

  it("runs a registered type's compute in the sandbox, without its own executor", async () => {
    const registry = registryWith({ ...csv, executorKey: "recompute" });
    const executor = createExecutors({}, registry)["csv-aggregate"];
    expect(executor?.evaluate(spec, {})).toEqual({ accept: true, reasons: [] });
    const result = await executor?.execute(spec, { timeoutMs: 20_000 });
    expect(result?.output).toEqual(runCsvAggregate(spec));
    expect(result?.evidence.outputSha256).toBe(await hashJson(runCsvAggregate(spec)));
  }, 30_000);

  it("declines a version or spec it cannot run", () => {
    const executor = recomputeExecutor("csv-aggregate");
    expect(executor.evaluate({ ...spec, version: 2 }, {})).toEqual({
      accept: false,
      reasons: ["unsupported csv-aggregate version"],
    });
    expect(executor.evaluate({ ...spec, csv: "" }, {}).accept).toBe(false);
  });
});
