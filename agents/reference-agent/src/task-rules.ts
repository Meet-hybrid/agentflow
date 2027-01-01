/**
 * Operator rules for choosing which tasks the reference agent takes.
 *
 * Rules live in a JSON config file (point `AGENT_CONFIG_FILE` at it):
 *
 * ```json
 * {
 *   "minRewardPerToken": { "XLM": "2", "USDC": "0.5" },
 *   "acceptedTaskTypes": ["csv-aggregate"],
 *   "minTimeBeforeDeadlineSeconds": 3600,
 *   "maxInputSizeBytes": 65536,
 *   "defaultToolSpendingCap": {
 *     "asset": "CBIELTK6YBZJU5UP2WWQEUCYKLPU6AUNZ2BQ4WWFEIE3USCIHMXQDAMA",
 *     "amount": "0.05"
 *   }
 * }
 * ```
 *
 * Every field is optional; an omitted field keeps the agent's previous
 * behaviour (the `AGENT_MIN_REWARD` floor for every token, every task type
 * it has an executor and a registered capability for, only the execution
 * margin before the deadline, and no extra input-size cap). Tool payment caps
 * can be set globally and overridden per task UUID. The file is validated with
 * zod at start-up: a bad config stops the agent with a clear message instead
 * of silently taking the wrong tasks.
 */
import { readFile } from "node:fs/promises";
import { toBaseUnits } from "@agentflow/stellar";
import { z } from "zod";

/** Decimal amount with at most 7 places (Stellar asset precision); zero allowed. */
const decimalAmount = z
  .string()
  .regex(/^\d+(\.\d{1,7})?$/, "must be a decimal amount with at most 7 places");

const toolSpendingCap = z.strictObject({
  asset: z.string().regex(/^C[A-Z2-7]{55}$/, "must be a Stellar token contract address"),
  amount: decimalAmount,
});

export const taskRulesSchema = z.strictObject({
  /**
   * Minimum reward to apply for, per reward token (asset code), in the
   * token's own units. When this map is set, a task paid in a token that is
   * not listed is skipped: the operator has not priced that token.
   */
  minRewardPerToken: z
    .record(z.string().min(1).max(12), decimalAmount)
    .refine((m) => Object.keys(m).length > 0, "must list at least one token")
    .optional(),
  /** Task types the agent may take; anything else is skipped. */
  acceptedTaskTypes: z
    .array(
      z.string().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/, "must be a task type name like csv-aggregate"),
    )
    .min(1, "must list at least one task type")
    .refine((types) => new Set(types).size === types.length, "must not repeat a task type")
    .optional(),
  /**
   * Minimum time that must remain before a task's deadline for the agent to
   * apply, in seconds. This is a floor on top of the execution margin the
   * agent always keeps (the task's own time limit plus 15 minutes).
   */
  minTimeBeforeDeadlineSeconds: z.number().int().min(0).optional(),
  /**
   * Largest task input (the spec, as UTF-8 JSON) the agent will take, in
   * bytes.
   */
  maxInputSizeBytes: z.number().int().positive().optional(),
  /** Default per-task tool budget. x402 amounts are paid in this token only. */
  defaultToolSpendingCap: toolSpendingCap.optional(),
  /** Per-task overrides keyed by AgentFlow task UUID. */
  toolSpendingCapPerTask: z.record(z.uuid(), toolSpendingCap).optional(),
  /**
   * Directories containing external executor plugins (paths only; never
   * secrets or environment maps).
   */
  pluginDirs: z.array(z.string().min(1)).optional(),
});

export type TaskRules = z.infer<typeof taskRulesSchema>;

/** Thrown when the operator's config file cannot be used. */
export class TaskRulesConfigError extends Error {
  override name = "TaskRulesConfigError";
}

/**
 * Validates already-parsed config data. Throws TaskRulesConfigError with a
 * message naming the source and every problem found.
 */
export function parseTaskRules(data: unknown, source = "task rules"): TaskRules {
  const parsed = taskRulesSchema.safeParse(data);
  if (!parsed.success) {
    const problems = parsed.error.issues
      .map((i) => `${i.path.join(".") || "(root)"}: ${i.message}`)
      .join("; ");
    throw new TaskRulesConfigError(`invalid agent config in ${source}: ${problems}`);
  }
  return parsed.data;
}

/** Reads and validates the JSON config file at `path`. */
export async function loadTaskRulesFile(path: string): Promise<TaskRules> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (e) {
    throw new TaskRulesConfigError(
      `cannot read agent config file ${path}: ${(e as Error).message}`,
    );
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (e) {
    throw new TaskRulesConfigError(
      `invalid agent config in ${path}: not valid JSON (${(e as Error).message})`,
    );
  }
  return parseTaskRules(data, path);
}

export interface RuleTask {
  taskType: string;
  spec?: unknown;
  reward: { asset: string; amount: string };
  deadline: string;
  constraints: { maxDurationSeconds: number };
}

/** Size of a task input: the spec as UTF-8 JSON, in bytes. */
export function inputSizeBytes(spec: unknown): number {
  if (spec === undefined) return 0;
  return new TextEncoder().encode(JSON.stringify(spec) ?? "").length;
}

/**
 * Applies the operator rules to one task and returns a reason for every rule
 * it breaks (empty when the task may be taken). `fallbackMinReward` is the
 * agent's plain minimum reward, used only when the rules set no per-token
 * minimums.
 */
export function evaluateTaskRules(
  task: RuleTask,
  rules: TaskRules,
  fallbackMinReward: string,
  now: number = Date.now(),
): string[] {
  const reasons: string[] = [];

  if (rules.acceptedTaskTypes && !rules.acceptedTaskTypes.includes(task.taskType)) {
    reasons.push(
      `task type ${task.taskType} is not in acceptedTaskTypes (${rules.acceptedTaskTypes.join(", ")})`,
    );
  }

  const perToken = rules.minRewardPerToken;
  if (perToken && !(task.reward.asset in perToken)) {
    reasons.push(`no minimum reward configured for token ${task.reward.asset}`);
  } else {
    const minimum = perToken?.[task.reward.asset] ?? fallbackMinReward;
    try {
      if (toBaseUnits(task.reward.amount) < toBaseUnits(minimum)) {
        reasons.push(
          `reward ${task.reward.amount} ${task.reward.asset} below minimum ${minimum} ${task.reward.asset}`,
        );
      }
    } catch {
      reasons.push("unreadable reward");
    }
  }

  // Always keep room to execute; the operator floor can only add to that.
  const executionMarginMs = task.constraints.maxDurationSeconds * 1000 + 15 * 60_000;
  const requiredMs = Math.max(executionMarginMs, (rules.minTimeBeforeDeadlineSeconds ?? 0) * 1000);
  const timeLeftMs = new Date(task.deadline).getTime() - now;
  if (timeLeftMs < requiredMs) {
    reasons.push(
      `deadline too close: ${Math.max(0, Math.floor(timeLeftMs / 1000))}s left, ` +
        `need at least ${Math.ceil(requiredMs / 1000)}s before the deadline`,
    );
  }

  if (rules.maxInputSizeBytes !== undefined) {
    const size = inputSizeBytes(task.spec);
    if (size > rules.maxInputSizeBytes) {
      reasons.push(`input size ${size} bytes exceeds maximum ${rules.maxInputSizeBytes} bytes`);
    }
  }

  return reasons;
}
