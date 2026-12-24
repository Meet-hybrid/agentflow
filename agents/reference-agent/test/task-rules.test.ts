import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { keypairSigner } from "@agentflow/stellar";
import { Keypair } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { ReferenceAgent } from "../src/agent.ts";
import {
  evaluateTaskRules,
  inputSizeBytes,
  loadTaskRulesFile,
  parseTaskRules,
  type RuleTask,
  TaskRulesConfigError,
} from "../src/task-rules.ts";

const NOW = Date.parse("2026-12-18T12:00:00Z");

const task = (overrides: Partial<RuleTask> = {}): RuleTask => ({
  taskType: "csv-aggregate",
  spec: { type: "csv-aggregate", version: 1, csv: "a,b\n1,2\n" },
  reward: { asset: "XLM", amount: "12.5" },
  deadline: new Date(NOW + 24 * 3600_000).toISOString(),
  constraints: { maxDurationSeconds: 300 },
  ...overrides,
});

describe("task rules: minimum reward per token", () => {
  it("accepts a reward at or above the token's minimum", () => {
    const rules = { minRewardPerToken: { XLM: "12.5", USDC: "1" } };
    expect(evaluateTaskRules(task(), rules, "1", NOW)).toEqual([]);
  });

  it("skips a reward below the token's minimum, naming both amounts", () => {
    const rules = { minRewardPerToken: { XLM: "20" } };
    const reasons = evaluateTaskRules(task(), rules, "1", NOW);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain("12.5 XLM");
    expect(reasons[0]).toContain("20 XLM");
  });

  it("uses each token's own minimum", () => {
    const rules = { minRewardPerToken: { XLM: "20", USDC: "1" } };
    const usdc = task({ reward: { asset: "USDC", amount: "12.5" } });
    expect(evaluateTaskRules(usdc, rules, "1", NOW)).toEqual([]);
  });

  it("skips a token with no configured minimum", () => {
    const rules = { minRewardPerToken: { USDC: "1" } };
    const reasons = evaluateTaskRules(task(), rules, "1", NOW);
    expect(reasons).toEqual(["no minimum reward configured for token XLM"]);
  });

  it("falls back to the plain minimum reward when no per-token rules are set", () => {
    expect(evaluateTaskRules(task(), {}, "100", NOW)[0]).toContain("below minimum 100 XLM");
    expect(evaluateTaskRules(task(), {}, "1", NOW)).toEqual([]);
  });
});

describe("task rules: accepted task types", () => {
  it("accepts a listed type and skips an unlisted one with the reason", () => {
    const rules = { acceptedTaskTypes: ["js-function"] };
    expect(evaluateTaskRules(task({ taskType: "js-function" }), rules, "1", NOW)).toEqual([]);
    const reasons = evaluateTaskRules(task(), rules, "1", NOW);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain("csv-aggregate is not in acceptedTaskTypes (js-function)");
  });
});

describe("task rules: minimum time before the deadline", () => {
  it("skips a task whose deadline is inside the operator floor", () => {
    const rules = { minTimeBeforeDeadlineSeconds: 3600 };
    const soon = task({ deadline: new Date(NOW + 1800_000).toISOString() });
    const reasons = evaluateTaskRules(soon, rules, "1", NOW);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain("deadline too close");
    expect(reasons[0]).toContain("need at least 3600s");
  });

  it("accepts a task outside the floor", () => {
    const rules = { minTimeBeforeDeadlineSeconds: 3600 };
    const later = task({ deadline: new Date(NOW + 7200_000).toISOString() });
    expect(evaluateTaskRules(later, rules, "1", NOW)).toEqual([]);
  });

  it("still keeps the execution margin when no floor is configured", () => {
    // 10 minutes left, but the task may run 300s and the agent keeps 15
    // minutes of margin on top.
    const tight = task({ deadline: new Date(NOW + 600_000).toISOString() });
    const reasons = evaluateTaskRules(tight, {}, "1", NOW);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain("deadline too close");
  });
});

describe("task rules: maximum input size", () => {
  it("skips an input over the cap, naming the sizes", () => {
    const big = task({ spec: { type: "csv-aggregate", csv: "x".repeat(1000) } });
    const reasons = evaluateTaskRules(big, { maxInputSizeBytes: 100 }, "1", NOW);
    expect(reasons).toHaveLength(1);
    expect(reasons[0]).toContain(`input size ${inputSizeBytes(big.spec)} bytes`);
    expect(reasons[0]).toContain("exceeds maximum 100 bytes");
  });

  it("accepts an input at or under the cap", () => {
    const size = inputSizeBytes(task().spec);
    expect(evaluateTaskRules(task(), { maxInputSizeBytes: size }, "1", NOW)).toEqual([]);
  });

  it("counts UTF-8 bytes, not characters", () => {
    expect(inputSizeBytes({ csv: "é" })).toBeGreaterThan(JSON.stringify({ csv: "é" }).length);
  });
});

describe("task rules: config validation", () => {
  it("accepts a full valid config and an empty one", () => {
    expect(
      parseTaskRules({
        minRewardPerToken: { XLM: "2", USDC: "0.5" },
        acceptedTaskTypes: ["csv-aggregate", "js-function"],
        minTimeBeforeDeadlineSeconds: 3600,
        maxInputSizeBytes: 65536,
      }),
    ).toMatchObject({ maxInputSizeBytes: 65536 });
    expect(parseTaskRules({})).toEqual({});
  });

  it("rejects unknown fields, bad amounts and bad values with a clear message", () => {
    const bad: unknown[] = [
      { minReward: "2" },
      { minRewardPerToken: { XLM: "two" } },
      { minRewardPerToken: { XLM: "-1" } },
      { minRewardPerToken: {} },
      { acceptedTaskTypes: [] },
      { acceptedTaskTypes: ["csv-aggregate", "csv-aggregate"] },
      { acceptedTaskTypes: ["CSV Aggregate"] },
      { minTimeBeforeDeadlineSeconds: -5 },
      { minTimeBeforeDeadlineSeconds: 1.5 },
      { maxInputSizeBytes: 0 },
      "not an object",
    ];
    for (const data of bad) {
      expect(() => parseTaskRules(data, "agent.config.json"), JSON.stringify(data)).toThrow(
        TaskRulesConfigError,
      );
      expect(() => parseTaskRules(data, "agent.config.json")).toThrow(/invalid agent config/);
    }
  });

  it("names the offending field", () => {
    expect(() => parseTaskRules({ maxInputSizeBytes: -1 })).toThrow(/maxInputSizeBytes/);
  });

  it("validates default and per-task tool spending caps", () => {
    const cap = { asset: `C${"A".repeat(55)}`, amount: "0.05" };
    expect(
      parseTaskRules({
        defaultToolSpendingCap: cap,
        toolSpendingCapPerTask: {
          "00000000-0000-4000-8000-000000000001": { ...cap, amount: "0.1" },
        },
      }),
    ).toMatchObject({ defaultToolSpendingCap: cap });
    expect(() =>
      parseTaskRules({ defaultToolSpendingCap: { ...cap, amount: "0.00000001" } }),
    ).toThrow(/defaultToolSpendingCap.amount/);
    expect(() => parseTaskRules({ toolSpendingCapPerTask: { invalid: cap } })).toThrow(
      /toolSpendingCapPerTask/,
    );
  });

  it("loads a config file, and stops on a missing or malformed one", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agentflow-rules-"));
    const good = join(dir, "agent.config.json");
    await writeFile(good, JSON.stringify({ acceptedTaskTypes: ["csv-aggregate"] }));
    await expect(loadTaskRulesFile(good)).resolves.toEqual({
      acceptedTaskTypes: ["csv-aggregate"],
    });

    await expect(loadTaskRulesFile(join(dir, "missing.json"))).rejects.toThrow(
      /cannot read agent config file/,
    );

    const malformed = join(dir, "malformed.json");
    await writeFile(malformed, "{ not json");
    await expect(loadTaskRulesFile(malformed)).rejects.toThrow(/not valid JSON/);

    const invalid = join(dir, "invalid.json");
    await writeFile(invalid, JSON.stringify({ maxInputSizeBytes: "big" }));
    await expect(loadTaskRulesFile(invalid)).rejects.toThrow(/invalid agent config/);
  });

  it("stops the agent at start-up on a bad config", () => {
    expect(
      () =>
        new ReferenceAgent({
          apiUrl: "http://127.0.0.1:8787",
          apiKey: "afk_test",
          signer: keypairSigner(Keypair.random().secret()),
          minReward: "1",
          taskRules: { maxInputSizeBytes: 0 },
          stateDir: "/tmp/agentflow-rules-test",
          maxExecutionAttempts: 1,
          maxFeeStroops: 1n,
        }),
    ).toThrow(/invalid agent config.*maxInputSizeBytes/);
  });
});
