import { type EscrowInvocation, escrowTxProblems } from "@agentflow/stellar";

export interface TransactionReview {
  taskId: string;
  invocation: EscrowInvocation;
  reasons: string[];
}

export type UnsafeTransactionApprover = (review: TransactionReview) => Promise<boolean> | boolean;

export async function authorizeEscrowTransaction(
  invocation: EscrowInvocation,
  expected: {
    contractId: string;
    fn: string;
    taskId: string;
    source: string;
    maxFee: bigint;
    args: readonly unknown[];
  },
  approveUnsafe?: UnsafeTransactionApprover,
): Promise<string[]> {
  const reasons = escrowTxProblems(invocation, expected);
  if (!reasons.length) return [];
  if (approveUnsafe && (await approveUnsafe({ taskId: expected.taskId, invocation, reasons }))) {
    return reasons;
  }
  throw new Error(`refusing to sign: ${reasons.join("; ")}`);
}
