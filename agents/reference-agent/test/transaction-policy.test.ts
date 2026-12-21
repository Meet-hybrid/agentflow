import { describe, expect, it } from "vitest";
import type { EscrowInvocation } from "@agentflow/stellar";
import { authorizeEscrowTransaction } from "../src/transaction-policy.ts";

const invocation: EscrowInvocation = {
  source: "Gsource",
  fee: 100n,
  contractId: "Cescrow",
  fn: "submit",
  args: ["task-on-chain", "evidence-digest"],
  argumentNames: ["task ID", "evidence digest"],
};

const expected = {
  source: "Gsource",
  contractId: "Cescrow",
  fn: "submit",
  taskId: "task-on-chain",
  maxFee: 200n,
  args: ["task-on-chain", "evidence-digest"],
};

describe("transaction policy", () => {
  it("allows a transaction matching every expected argument without prompting", async () => {
    let prompted = false;
    const reasons = await authorizeEscrowTransaction(invocation, expected, () => {
      prompted = true;
      return true;
    });

    expect(reasons).toEqual([]);
    expect(prompted).toBe(false);
  });

  it("blocks mismatches by default and reports their reasons", async () => {
    await expect(
      authorizeEscrowTransaction(
        { ...invocation, args: ["task-on-chain", "wrong-digest"] },
        expected,
      ),
    ).rejects.toThrow("argument 2 does not match the expected value");
  });

  it("permits only an explicit approver to override a decoded mismatch", async () => {
    const reviewed: string[] = [];
    const reasons = await authorizeEscrowTransaction(
      { ...invocation, args: ["task-on-chain", "wrong-digest"] },
      expected,
      ({ reasons: problems }) => {
        reviewed.push(...problems);
        return true;
      },
    );

    expect(reviewed).toEqual(["argument 2 does not match the expected value"]);
    expect(reasons).toEqual(reviewed);
  });

  it("keeps a rejected operator approval blocked", async () => {
    await expect(
      authorizeEscrowTransaction({ ...invocation, fee: 300n }, expected, () => false),
    ).rejects.toThrow("fee 300 exceeds the cap of 200");
  });
});
