import { describe, expect, it } from "vitest";
import type { SpendingProjection } from "../src/api.ts";
import { spendingCapUsageLabel, validSpendingCapInput } from "../src/pages/Dashboard.tsx";
import { fundingActionDisabled } from "../src/pages/TaskDetail.tsx";

describe("client spending cap controls (#146)", () => {
  it("validates decimal limits and formats live usage", () => {
    expect(validSpendingCapInput("0")).toBe(true);
    expect(validSpendingCapInput("1.1234567")).toBe(true);
    expect(validSpendingCapInput("1.12345678")).toBe(false);
    expect(validSpendingCapInput("-1")).toBe(false);
    expect(
      spendingCapUsageLabel({
        asset: "XLM",
        period: "daily",
        cap: "3",
        usage: "1",
        remaining: "2",
      }),
    ).toBe("Used: 1 · Remaining: 2");
  });

  it("blocks funding while cap status is unavailable or over the limit", () => {
    const projection = (allowed: boolean) => ({ allowed }) as SpendingProjection;
    expect(fundingActionDisabled(false, true, null, null)).toBe(true);
    expect(fundingActionDisabled(false, false, null, projection(false))).toBe(true);
    expect(fundingActionDisabled(false, false, null, projection(true))).toBe(false);
  });
});
