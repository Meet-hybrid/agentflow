import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type CsvAggregateSpec,
  formatDecimal,
  parseCsv,
  parseDecimal,
  runCsvAggregate,
} from "../src/index.ts";

const spec = (csv: string, extra: Partial<CsvAggregateSpec> = {}): CsvAggregateSpec => ({
  type: "csv-aggregate",
  version: 1,
  csv,
  groupBy: "region",
  metrics: [
    { column: "amount", op: "count" },
    { column: "amount", op: "sum" },
    { column: "amount", op: "avg" },
    { column: "amount", op: "min" },
    { column: "amount", op: "max" },
  ],
  decimals: 2,
  ...extra,
});

function shuffle<T>(items: T[], seed: number): T[] {
  const out = [...items];
  let s = seed >>> 0;
  const rand = () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [out[i], out[j]] = [out[j] as T, out[i] as T];
  }
  return out;
}

function toCsvLine(fields: string[]): string {
  return fields
    .map((f) => {
      if (f === "" || /[",\n\r]/.test(f)) return `"${f.replace(/"/g, '""')}"`;
      return f;
    })
    .join(",");
}

const safeText = fc.string({ maxLength: 20 }).filter((s) => !/[\r\n",]/.test(s) && s.length > 0);
const groupKey = fc.oneof(safeText, fc.constantFrom("eu", "us", "asia", "emea", "apac", "latam"));
const amount = fc
  .tuple(fc.integer({ min: -99999, max: 99999 }), fc.integer({ min: 0, max: 99 }))
  .map(([whole, frac]) => {
    const sign = whole < 0 ? "-" : "";
    return `${sign}${Math.abs(whole)}.${String(frac).padStart(2, "0")}`;
  });

const dataRow = fc.tuple(groupKey, amount).map(([g, a]) => ({ region: g, amount: a }));

const csvFromRows = (
  rows: { region: string; amount: string }[],
  eol: string,
  quoteAll: boolean,
) => {
  const header = quoteAll ? '"region","amount"' : "region,amount";
  const lines = rows.map((r) => {
    if (quoteAll) return `"${r.region.replace(/"/g, '""')}","${r.amount}"`;
    return toCsvLine([r.region, r.amount]);
  });
  return [header, ...lines].join(eol) + eol;
};

describe("csv-aggregate property tests", () => {
  it("result does not depend on row order", () => {
    fc.assert(
      fc.property(
        fc.array(dataRow, { minLength: 1, maxLength: 40 }),
        fc.integer(),
        (rows, seed) => {
          const csv = csvFromRows(rows, "\n", false);
          const shuffledCsv = csvFromRows(shuffle(rows, seed), "\n", false);
          expect(runCsvAggregate(spec(shuffledCsv))).toEqual(runCsvAggregate(spec(csv)));
        },
      ),
      { numRuns: 200 },
    );
  });

  it("adding a row changes sum and count by exactly that row", () => {
    fc.assert(
      fc.property(fc.array(dataRow, { minLength: 1, maxLength: 30 }), dataRow, (rows, extra) => {
        const base = runCsvAggregate(spec(csvFromRows(rows, "\n", false)));
        const added = runCsvAggregate(spec(csvFromRows([...rows, extra], "\n", false)));

        expect(added.inputRows).toBe(base.inputRows + 1);

        const baseMap = new Map(base.rows.map((r) => [r[0], r]));
        const addedMap = new Map(added.rows.map((r) => [r[0], r]));
        const keys = new Set([...baseMap.keys(), ...addedMap.keys()]);

        for (const key of keys) {
          const b = baseMap.get(key);
          const a = addedMap.get(key);
          if (key === extra.region) {
            expect(a).toBeDefined();
            const bCount = b ? BigInt(b[1] as string) : 0n;
            const bSum = b ? parseDecimal(b[2] as string) : 0n;
            const aCount = BigInt((a as string[])[1] as string);
            const aSum = parseDecimal((a as string[])[2] as string);
            expect(aCount).toBe(bCount + 1n);
            expect(formatDecimal(aSum - bSum, 2)).toBe(
              formatDecimal(parseDecimal(extra.amount), 2),
            );
          } else {
            expect(a).toEqual(b);
          }
        }
      }),
      { numRuns: 200 },
    );
  });

  it("quoting and line endings do not change the result", () => {
    fc.assert(
      fc.property(
        fc.array(dataRow, { minLength: 1, maxLength: 40 }),
        fc.constantFrom("\n", "\r\n"),
        fc.boolean(),
        (rows, eol, quoteAll) => {
          const plain = csvFromRows(rows, "\n", false);
          const variant = csvFromRows(rows, eol, quoteAll);
          expect(runCsvAggregate(spec(variant))).toEqual(runCsvAggregate(spec(plain)));
        },
      ),
      { numRuns: 200 },
    );
  });

  it("parsing a serialized CSV round-trips field values", () => {
    const field = fc.string({ maxLength: 30 }).filter((s) => !/[\r\n]/.test(s));
    fc.assert(
      fc.property(
        fc.array(fc.array(field, { minLength: 1, maxLength: 5 }), { minLength: 1, maxLength: 20 }),
        (rows) => {
          const width = rows[0]?.length ?? 0;
          fc.pre(width > 0 && rows.every((r) => r.length === width));
          const csv = rows.map((r) => toCsvLine(r)).join("\n");
          expect(parseCsv(csv)).toEqual(rows);
        },
      ),
      { numRuns: 200 },
    );
  });
});
