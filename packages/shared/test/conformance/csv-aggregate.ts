import { MAX_CSV_BYTES, MAX_ROWS } from "../../src/csv-aggregate.ts";
import type { ConformanceCases } from "./cases.ts";

const spec = {
  type: "csv-aggregate",
  version: 1,
  csv: "region,amount\nnorth,0.1\nsouth,5\nnorth,0.2\n",
  groupBy: "region",
  metrics: [{ column: "amount", op: "sum" }],
  decimals: 2,
};
const output = {
  columns: ["region", "sum_amount"],
  rows: [
    ["north", "0.30"],
    ["south", "5.00"],
  ],
  inputRows: 3,
};
const rows = (count: number) => `region,amount\n${"a,1\n".repeat(count)}`;

export const csvAggregateCases: ConformanceCases = {
  accepted: [
    { name: "sums by group", spec, output },
    {
      name: "the most rows allowed",
      spec: { ...spec, csv: rows(MAX_ROWS) },
      output: {
        columns: output.columns,
        rows: [["a", `${MAX_ROWS}.00`]],
        inputRows: MAX_ROWS,
      },
    },
  ],
  mismatched: [
    { name: "a wrong total", spec, output: { ...output, rows: [["north", "0.31"]] } },
    { name: "too many rows", spec: { ...spec, csv: rows(MAX_ROWS + 1) }, output },
    { name: "a group column that is missing", spec: { ...spec, groupBy: "nope" }, output },
    { name: "an unclosed quote", spec: { ...spec, csv: 'region,amount\n"a,1' }, output },
    { name: "a prototype key as a group", spec: { ...spec, groupBy: "__proto__" }, output },
  ],
  rejectedSpecs: [
    { name: "an oversized CSV", value: { ...spec, csv: "x".repeat(MAX_CSV_BYTES + 1) } },
    { name: "no metrics", value: { ...spec, metrics: [] } },
    { name: "an unknown operation", value: { ...spec, metrics: [{ column: "a", op: "eval" }] } },
  ],
  rejectedOutputs: [
    { name: "a cell over the limit", value: { ...output, rows: [["x".repeat(201)]] } },
    { name: "numbers in place of text", value: { ...output, rows: [[1]] } },
  ],
};
