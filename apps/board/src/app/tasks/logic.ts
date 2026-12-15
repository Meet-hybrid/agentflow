// The escrow's rules, as pure functions, so the page only offers what the
// contract will accept. Mirrors contracts/escrow/src/lib.rs.

export const STATES = [
  "Funded",
  "Assigned",
  "Submitted",
  "Released",
  "Refunded",
  "Disputed",
  "Resolved",
] as const;
export type State = (typeof STATES)[number];

export const MAX_DEADLINE_SECONDS = 90 * 24 * 60 * 60;
const STROOPS_PER_XLM = 10_000_000n;

export type Task = {
  client: string;
  token: string;
  amount: bigint;
  deadline: number;
  arbiter: string;
  reviewWindow: number;
  payee: string | null;
  evidence: string | null;
  submittedAt: number;
  rejections: number;
  rejectedAt: number;
  state: State;
};

export type Action =
  | "assign"
  | "submit"
  | "approve"
  | "reject"
  | "claim"
  | "abandon"
  | "refund"
  | "dispute";

export type Offer = { action: Action; ready: boolean; why?: string };

export const ACTION_LABEL: Record<Action, string> = {
  assign: "Assign an agent",
  submit: "Submit work",
  approve: "Approve and pay",
  reject: "Reject this submission",
  claim: "Claim payment",
  abandon: "Withdraw from the task",
  refund: "Refund to me",
  dispute: "Open a dispute",
};

export function wait(seconds: number): string {
  if (seconds <= 0) return "now";
  const d = Math.floor(seconds / 86_400);
  const h = Math.floor((seconds % 86_400) / 3_600);
  const m = Math.ceil((seconds % 3_600) / 60);
  if (d > 0) return `in ${d}d ${h}h`;
  if (h > 0) return `in ${h}h ${m}m`;
  return `in ${m} min`;
}

// What `account` may do with `task` at ledger time `now`. Actions that are
// theirs but not yet allowed come back with ready=false and the reason.
export function offersFor(task: Task, account: string | null, now: number): Offer[] {
  if (!account) return [];
  const isClient = account === task.client;
  const isPayee = account === task.payee;
  const offers: Offer[] = [];
  const reviewEnds = task.submittedAt + task.reviewWindow;

  if (isClient) {
    switch (task.state) {
      case "Funded":
        offers.push(
          now < task.deadline
            ? { action: "assign", ready: true }
            : { action: "assign", ready: false, why: "The deadline has passed" },
          { action: "refund", ready: true },
        );
        break;
      case "Assigned": {
        const disputeOpenUntil = task.rejections > 0 ? task.rejectedAt + task.reviewWindow : 0;
        if (now <= task.deadline)
          offers.push({
            action: "refund",
            ready: false,
            why: `Possible after the deadline, ${wait(task.deadline + 1 - now)}`,
          });
        else if (now < disputeOpenUntil)
          offers.push({
            action: "refund",
            ready: false,
            why: `The agent can still dispute your rejection; possible ${wait(disputeOpenUntil - now)}`,
          });
        else offers.push({ action: "refund", ready: true });
        offers.push({ action: "dispute", ready: true });
        break;
      }
      case "Submitted":
        offers.push({ action: "approve", ready: true });
        offers.push(
          now < reviewEnds
            ? { action: "reject", ready: true }
            : { action: "reject", ready: false, why: "The review window has closed" },
        );
        offers.push({ action: "dispute", ready: true });
        break;
    }
  }

  if (isPayee) {
    switch (task.state) {
      case "Assigned":
        offers.push(
          now <= task.deadline
            ? { action: "submit", ready: true }
            : { action: "submit", ready: false, why: "The deadline has passed" },
          { action: "abandon", ready: true },
          { action: "dispute", ready: true },
        );
        break;
      case "Submitted":
        offers.push(
          now >= reviewEnds
            ? { action: "claim", ready: true }
            : {
                action: "claim",
                ready: false,
                why: `If the client does nothing, possible ${wait(reviewEnds - now)}`,
              },
          { action: "abandon", ready: true },
          { action: "dispute", ready: true },
        );
        break;
    }
  }
  return offers;
}

export function roleOf(task: Task, account: string | null): string {
  if (!account) return "Not connected";
  if (account === task.client) return "You are the client";
  if (account === task.payee) return "You are the agent";
  if (account === task.arbiter) return "You are the arbiter";
  return "You are not part of this task";
}

export function describe(task: Task, now: number): string {
  switch (task.state) {
    case "Funded":
      return "Funded and waiting for the client to assign an agent.";
    case "Assigned":
      return task.rejections > 0
        ? `Assigned. The last submission was rejected (${task.rejections} so far); the agent can resubmit before the deadline.`
        : "Assigned. Waiting for the agent to submit work.";
    case "Submitted": {
      const left = task.submittedAt + task.reviewWindow - now;
      return left > 0
        ? `Work submitted. The client can approve or reject it; if they do neither, the agent can claim ${wait(left)}.`
        : "Work submitted and the review window has passed: the agent can claim the payment.";
    }
    case "Released":
      return "Paid to the agent. Finished.";
    case "Refunded":
      return "Refunded to the client. Finished.";
    case "Disputed":
      return "Frozen for the arbiter, who decides how the money is split.";
    case "Resolved":
      return "Split by the arbiter. Finished.";
  }
}

export function xlmToStroops(value: string): bigint {
  const [whole = "", frac = "", extra] = value.trim().split(".");
  if (extra !== undefined || !/^\d*$/.test(whole) || !/^\d*$/.test(frac) || frac.length > 7)
    throw new Error(`"${value}" is not an XLM amount (up to 7 decimals).`);
  return BigInt(whole || "0") * STROOPS_PER_XLM + BigInt(frac.padEnd(7, "0"));
}

export function formatXlm(stroops: bigint): string {
  const whole = stroops / STROOPS_PER_XLM;
  const frac = (stroops % STROOPS_PER_XLM).toString().padStart(7, "0").replace(/0+$/, "");
  return `${whole}${frac ? `.${frac}` : ""} XLM`;
}

export function fundProblem(amount: string, deadlineSeconds: number): string | null {
  let stroops: bigint;
  try {
    stroops = xlmToStroops(amount);
  } catch (cause) {
    return (cause as Error).message;
  }
  if (stroops <= 0n) return "The amount must be more than 0.";
  if (!Number.isFinite(deadlineSeconds) || deadlineSeconds < 60)
    return "Give the agent at least a minute.";
  if (deadlineSeconds > MAX_DEADLINE_SECONDS) return "The deadline can be at most 90 days away.";
  return null;
}

export const isTaskId = (value: string) => /^[0-9a-f]{64}$/.test(value.trim().toLowerCase());
export const isAccount = (value: string) => /^G[A-Z2-7]{55}$/.test(value.trim());

export function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
