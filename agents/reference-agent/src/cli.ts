#!/usr/bin/env node
/**
 * AgentFlow reference agent.
 *
 *   node src/cli.ts run    # poll forever
 *   node src/cli.ts once   # a single discovery/work pass
 *
 * Configuration (environment):
 *   AGENTFLOW_API_URL          API base URL (default http://127.0.0.1:8787)
 *   AGENTFLOW_AGENT_KEY        agent API key (afk_...)
 *   AGENT_PAYOUT_STELLAR_KEY   Stellar CLI identity that signs for the payout account
 *                              (preferred: with --secure-store the key stays in the OS keyring)
 *   AGENT_PAYOUT_SECRET_FILE   or a file holding the secret (chmod 600)
 *   AGENT_PAYOUT_SECRET        or the secret itself (local testnet only)
 *   AGENT_TOOL_SPENDING_SECRET_FILE or AGENT_TOOL_SPENDING_SECRET
 *                              separate x402 key (chmod 600 file on POSIX; env on Windows);
 *                              required once the config file sets a tool spending cap
 *   SECRETS_PROVIDER           aws-secrets-manager reads all three keys from AWS instead,
 *                              using AWS_SECRET_ID_*; required with NODE_ENV=production
 *   AGENT_TOOL_PAYMENT_NETWORK Stellar x402 network (default stellar:testnet)
 *   AGENT_MIN_REWARD           minimum reward to apply for (default 1)
 *   AGENT_CONFIG_FILE          JSON file with operator task rules: minimum
 *                              reward per token, accepted task types, minimum
 *                              time before the deadline, maximum input size
 *                              (see agent.config.example.json; validated at
 *                              start-up, a bad config stops the agent)
 *   AGENT_POLL_SECONDS         poll interval for `run` (default 15)
 *   AGENT_CONCURRENCY          max tasks running at the same time (default 1)
 *   AGENT_SHUTDOWN_TIMEOUT_MS  how long to wait for in-flight tasks on shutdown
 *                              (default 30000 ms)
 *   AGENT_STATE_DIR            local state directory (default ./.agent-state)
 *   AGENT_MAX_FEE_STROOPS      highest fee the agent will sign (default 50000000 = 5 XLM)
 *   AGENT_CODE_MODEL           Claude model that writes js-function code (default claude-opus-5-5)
 *   ANTHROPIC_API_KEY          credentials for that model (or a profile from `ant auth login`)
 *   AGENT_PLUGIN_DIRS          optional path-delimiter-separated external plugin directories
 *                              (paths only; combined with `pluginDirs` in AGENT_CONFIG_FILE)
 *   AGENT_CONTAINER_SANDBOX    comma-separated task types to run in the optional rootless
 *                              container sandbox (default: none; the process sandbox is used)
 *   AGENT_CONTAINER_RUNTIME    container runtime command (default podman)
 *   AGENT_CONTAINER_IMAGE      container image (default node:22-alpine)
 *   AGENT_CONTAINER_CPUS       CPU limit in cores (default 1)
 *   AGENT_CONTAINER_MEMORY_MB  memory limit in MiB (default 256)
 *
 * The agent only takes the task types it is registered for: add the
 * js-function capability to the agent to let it take code tasks.
 */
import { delimiter, dirname } from "node:path";
import { createInterface } from "node:readline/promises";
import {
  AwsSecretsManagerProvider,
  cliSigner,
  keypairSigner,
  resolveSecret,
  type SecretProvider,
  type Signer,
} from "@agentflow/stellar";
import { ReferenceAgent } from "./agent.ts";
import { ApiClient } from "./api-client.ts";
import { ClaudeCodeWriter } from "./executors/claude-writer.ts";
import { type CreateExecutorsOptions, createExecutors } from "./executors/index.ts";
import {
  type PaymentRail,
  requireToolSpendingSecret,
  X402StellarPaymentRail,
} from "./payment-rail.ts";
import { type ExternalPluginExecutor, loadPluginExecutors } from "./plugins.ts";
import { loadTaskRulesFile, type TaskRules } from "./task-rules.ts";
import type { UnsafeTransactionApprover } from "./transaction-policy.ts";

async function payoutSigner(provider?: SecretProvider): Promise<Signer> {
  if (provider) return keypairSigner(await provider.getSecret("AGENT_PAYOUT_SECRET"));
  const alias = process.env.AGENT_PAYOUT_STELLAR_KEY;
  if (alias) return cliSigner(alias);
  const secret = resolveSecret("AGENT_PAYOUT_SECRET");
  if (!secret) {
    throw new Error(
      "set AGENT_PAYOUT_STELLAR_KEY (Stellar CLI identity), AGENT_PAYOUT_SECRET_FILE, or AGENT_PAYOUT_SECRET",
    );
  }
  return keypairSigner(secret);
}

/** Parses a positive integer from a string; returns undefined if blank or invalid. */
function parsePositiveInt(value: string | undefined, name: string): number | undefined {
  if (!value) return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 1) {
    throw new RangeError(`${name} must be a positive integer, got "${value}"`);
  }
  return n;
}

const approveUnsafeTransaction: UnsafeTransactionApprover | undefined =
  process.stdin.isTTY && process.stdout.isTTY
    ? async ({ taskId, invocation, reasons }) => {
        console.error("\nTransaction inspection found a policy mismatch.");
        console.error(`Task: ${taskId}`);
        console.error(`Contract: ${invocation.contractId}`);
        console.error(`Function: ${invocation.fn}`);
        console.error(`Source: ${invocation.source}`);
        console.error(`Fee: ${invocation.fee} stroops`);
        console.error(
          `Arguments: ${invocation.args
            .map(
              (arg, index) =>
                `${invocation.argumentNames[index] ?? `argument ${index + 1}`}: ${JSON.stringify(arg)}`,
            )
            .join("; ")}`,
        );
        for (const reason of reasons) console.error(`- ${reason}`);
        const prompt = createInterface({ input: process.stdin, output: process.stdout });
        try {
          return (
            (await prompt.question('Type "SIGN" to explicitly override this block: ')) === "SIGN"
          );
        } finally {
          prompt.close();
        }
      }
    : undefined;

const command = process.argv[2] ?? "run";
let secretProvider: SecretProvider | undefined;
if (process.env.SECRETS_PROVIDER === "aws-secrets-manager") {
  secretProvider = new AwsSecretsManagerProvider(process.env);
} else if (process.env.NODE_ENV === "production") {
  console.error("SECRETS_PROVIDER=aws-secrets-manager is required in production");
  process.exit(2);
} else if (process.env.SECRETS_PROVIDER && process.env.SECRETS_PROVIDER !== "environment") {
  console.error("the reference agent supports AWS Secrets Manager as its production provider");
  process.exit(2);
}
const key = secretProvider
  ? await secretProvider.getSecret("AGENTFLOW_AGENT_KEY")
  : process.env.AGENTFLOW_AGENT_KEY;
if (!key) {
  console.error("AGENTFLOW_AGENT_KEY is required");
  process.exit(2);
}

// Operator task rules are validated before anything else starts: a bad
// config stops the agent here with a clear message.
let taskRules: TaskRules | undefined;
if (process.env.AGENT_CONFIG_FILE) {
  try {
    taskRules = await loadTaskRulesFile(process.env.AGENT_CONFIG_FILE);
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(2);
  }
}

// External executor plugins are loaded from configured directories only
// (paths only — never secrets). Invalid or duplicate manifests fail fast.
const envPluginDirs = (process.env.AGENT_PLUGIN_DIRS ?? "")
  .split(delimiter)
  .map((entry) => entry.trim())
  .filter(Boolean);
const configPluginDirs = taskRules?.pluginDirs ?? [];
let pluginExecutors: ExternalPluginExecutor[] = [];
if (configPluginDirs.length > 0 || envPluginDirs.length > 0) {
  try {
    const fromConfig =
      configPluginDirs.length > 0
        ? await loadPluginExecutors(configPluginDirs, {
            baseDir: process.env.AGENT_CONFIG_FILE
              ? dirname(process.env.AGENT_CONFIG_FILE)
              : process.cwd(),
          })
        : [];
    const fromEnv =
      envPluginDirs.length > 0
        ? await loadPluginExecutors(envPluginDirs, { baseDir: process.cwd() })
        : [];
    pluginExecutors = [...fromConfig, ...fromEnv];
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(2);
  }
}

let concurrency: number | undefined;
try {
  concurrency = parsePositiveInt(process.env.AGENT_CONCURRENCY, "AGENT_CONCURRENCY");
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(2);
}

let shutdownTimeoutMs: number | undefined;
try {
  shutdownTimeoutMs = parsePositiveInt(
    process.env.AGENT_SHUTDOWN_TIMEOUT_MS,
    "AGENT_SHUTDOWN_TIMEOUT_MS",
  );
} catch (e) {
  console.error(e instanceof Error ? e.message : String(e));
  process.exit(2);
}

const containerTaskTypes = (process.env.AGENT_CONTAINER_SANDBOX ?? "")
  .split(",")
  .map((s) => s.trim())
  .filter(Boolean);
const sandbox: CreateExecutorsOptions["sandbox"] = containerTaskTypes.length
  ? Object.fromEntries(
      containerTaskTypes.map((taskType) => [taskType, { mode: "container" as const }]),
    )
  : undefined;

const apiUrl = process.env.AGENTFLOW_API_URL ?? "http://127.0.0.1:8787";
const agentSigner = await payoutSigner(secretProvider);

// Tool payments stay off until the operator sets a cap; from then on the
// separate spending key is required and checked before the agent starts.
let paymentRail: PaymentRail | undefined;
if (
  taskRules?.defaultToolSpendingCap ||
  Object.keys(taskRules?.toolSpendingCapPerTask ?? {}).length > 0
) {
  try {
    const apiClient = new ApiClient({ baseUrl: apiUrl, token: key });
    const rail = new X402StellarPaymentRail({
      spendingSecret: await requireToolSpendingSecret(process.env, secretProvider),
      network: process.env.AGENT_TOOL_PAYMENT_NETWORK ?? "stellar:testnet",
      stateDir: process.env.AGENT_STATE_DIR ?? ".agent-state",
      defaultCap: taskRules?.defaultToolSpendingCap,
      capsPerTask: taskRules?.toolSpendingCapPerTask,
      onSettlement: async (event) => {
        await apiClient.post(`/tasks/${event.taskId}/runs`, {
          status: "succeeded",
          message: "x402 tool payment settled",
          detail: {
            event: "tool_payment",
            amount: event.amount,
            asset: event.asset,
            payee: event.payee,
            quote: event.quote,
            settlementReference: event.settlementReference,
          },
        });
      },
    });
    if (rail.payerAddress === agentSigner.publicKey) {
      throw new Error("tool spending key must be different from the payout key");
    }
    await rail.init();
    paymentRail = rail;
  } catch (e) {
    console.error(e instanceof Error ? e.message : String(e));
    process.exit(2);
  }
}

const agent = new ReferenceAgent({
  apiUrl,
  apiKey: key,
  signer: agentSigner,
  minReward: process.env.AGENT_MIN_REWARD ?? "1",
  taskRules,
  paymentRail,
  stateDir: process.env.AGENT_STATE_DIR ?? ".agent-state",
  maxExecutionAttempts: 3,
  maxFeeStroops: BigInt(process.env.AGENT_MAX_FEE_STROOPS ?? "50000000"),
  approveUnsafeTransaction,
  concurrency,
  shutdownTimeoutMs,
  executors: createExecutors({
    writer: new ClaudeCodeWriter({ model: process.env.AGENT_CODE_MODEL || undefined }),
    plugins: pluginExecutors,
    sandbox,
  }),
});
await agent.init();
try {
  if (command === "once") {
    await agent.runOnce();
  } else if (command === "run") {
    const controller = new AbortController();
    process.on("SIGINT", () => controller.abort());
    process.on("SIGTERM", () => controller.abort());
    await agent.runForever(Number(process.env.AGENT_POLL_SECONDS ?? 15), controller.signal);
  } else {
    console.error(`unknown command ${command}; use run or once`);
    process.exit(2);
  }
} finally {
  await agent.shutdown();
}
