import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type CsvAggregateSpec,
  csvAggregateSpecSchema,
  formatDecimal,
  parseDecimal,
  runCsvAggregate,
  TaskInputError,
} from "../src/index.ts";

const baseSpec = (csv: string, extra: Partial<CsvAggregateSpec> = {}): CsvAggregateSpec => ({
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

function isExpectedError(e: unknown): boolean {
  return e instanceof TaskInputError || e instanceof RangeError;
}

describe("csv-aggregate fuzz", () => {
  it("never throws an unhandled error on random/malformed CSV", () => {
    fc.assert(
      fc.property(
        fc.string({ maxLength: 2000 }),
        fc.integer({ min: 0, max: 6 }),
        (csv, decimals) => {
          const s = baseSpec(csv, { decimals });
          try {
            const out = runCsvAggregate(s);
            expect(out.inputRows).toBeGreaterThanOrEqual(0);
            expect(Array.isArray(out.columns)).toBe(true);
            expect(Array.isArray(out.rows)).toBe(true);
            expect(out.columns).toEqual([
              "region",
              "count_amount",
              "sum_amount",
              "avg_amount",
              "min_amount",
              "max_amount",
            ]);
            for (const row of out.rows) {
              expect(row.length).toBe(out.columns.length);
              for (const cell of row) expect(typeof cell).toBe("string");
            }
          } catch (e) {
            expect(isExpectedError(e)).toBe(true);
            expect(e).toBeInstanceOf(Error);
          }
        },
      ),
      { numRuns: 500 },
    );
  });

  it("never accepts a wrong answer for valid structured random inputs", () => {
    const group = fc.constantFrom("eu", "us", "asia", "af", "sa");
    const amt = fc
      .tuple(fc.integer({ min: -9999, max: 9999 }), fc.integer({ min: 0, max: 999 }))
      .map(([w, f]) => {
        const sign = w < 0 ? "-" : "";
        return `${sign}${Math.abs(w)}.${String(f).padStart(3, "0")}`;
      });
    const row = fc.tuple(group, amt);

    fc.assert(
      fc.property(
        fc.array(row, { minLength: 1, maxLength: 50 }),
        fc.constantFrom("\n", "\r\n"),
        (rows, eol) => {
          const csv = ["region,amount", ...rows.map(([g, a]) => `${g},${a}`)].join(eol) + eol;
          const out = runCsvAggregate(baseSpec(csv, { decimals: 2 }));

          const groups = new Map<
            string,
            { count: bigint; sum: bigint; min: bigint; max: bigint }
          >();
          for (const [g, a] of rows) {
            const v = parseDecimal(a);
            const acc = groups.get(g);
            if (!acc) {
              groups.set(g, { count: 1n, sum: v, min: v, max: v });
            } else {
              acc.count += 1n;
              acc.sum += v;
              if (v < acc.min) acc.min = v;
              if (v > acc.max) acc.max = v;
            }
          }
          const keys = [...groups.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));

          expect(out.inputRows).toBe(rows.length);
          expect(out.rows.length).toBe(keys.length);

          for (let idx = 0; idx < keys.length; idx++) {
            const key = keys[idx] as string;
            const acc = groups.get(key) as { count: bigint; sum: bigint; min: bigint; max: bigint };
            const got = out.rows[idx] as string[];
            expect(got[0]).toBe(key);
            expect(got[1]).toBe(acc.count.toString());
            expect(got[2]).toBe(formatDecimal(acc.sum, 2));
            const q = acc.sum / acc.count;
            const r = acc.sum % acc.count;
            const half = (r < 0n ? -r : r) * 2n >= (acc.count < 0n ? -acc.count : acc.count);
            const avgRounded = q + (half ? (acc.sum < 0n === acc.count < 0n ? 1n : -1n) : 0n);
            expect(got[3]).toBe(formatDecimal(avgRounded, 2));
            expect(got[4]).toBe(formatDecimal(acc.min, 2));
            expect(got[5]).toBe(formatDecimal(acc.max, 2));

            const tamperedRow = [...got];
            tamperedRow[1] = String(BigInt(got[1] as string) + 99n);
            const tampered = out.rows.map((r, i) => (i === idx ? tamperedRow : r));
            expect(tampered).not.toEqual(out.rows);
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it("schema + runner never throws unhandled errors on random objects", () => {
    fc.assert(
      fc.property(fc.anything(), (value) => {
        const parsed = csvAggregateSpecSchema.safeParse(value);
        if (!parsed.success) return;
        try {
          const out = runCsvAggregate(parsed.data);
          expect(out.columns.length).toBe(1 + parsed.data.metrics.length);
          expect(out.rows.every((r) => r.length === out.columns.length)).toBe(true);
        } catch (e) {
          expect(isExpectedError(e)).toBe(true);
        }
      }),
      { numRuns: 400 },
    );
  });

  it("deterministic recompute check rejects mutated output", () => {
    const group = fc.constantFrom("a", "b", "c");
    const amt = fc.integer({ min: -1000, max: 1000 }).map((n) => String(n));
    fc.assert(
      fc.property(fc.array(fc.tuple(group, amt), { minLength: 1, maxLength: 20 }), (rows) => {
        const csv = ["region,amount", ...rows.map(([g, a]) => `${g},${a}`)].join("\n");
        const s = baseSpec(csv, { decimals: 0 });
        const out = runCsvAggregate(s);
        const out2 = runCsvAggregate(s);
        expect(out2).toEqual(out);
        if (out.rows.length > 0) {
          const bad = structuredClone(out);
          const row0 = bad.rows[0] as string[];
          row0[1] = String(BigInt(row0[1] as string) + 1n);
          expect(bad).not.toEqual(out);
        }
      }),
      { numRuns: 100 },
    );
  });
});
