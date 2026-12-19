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
 *   AGENT_MIN_REWARD           minimum reward to apply for (default 1)
 *   AGENT_CONFIG_FILE          JSON file with operator task rules: minimum
 *                              reward per token, accepted task types, minimum
 *                              time before the deadline, maximum input size
 *                              (see agent.config.example.json; validated at
 *                              start-up, a bad config stops the agent)
 *   AGENT_POLL_SECONDS         poll interval for `run` (default 15)
 *   AGENT_STATE_DIR            local state directory (default ./.agent-state)
 *   AGENT_MAX_FEE_STROOPS      highest fee the agent will sign (default 50000000 = 5 XLM)
 *   AGENT_CODE_MODEL           Claude model that writes js-function code (default claude-opus-5-5)
 *   ANTHROPIC_API_KEY          credentials for that model (or a profile from `ant auth login`)
 *   AGENT_PLUGIN_DIRS          optional path-delimiter-separated external plugin directories
 *                              (paths only; combined with `pluginDirs` in AGENT_CONFIG_FILE)
 *
 * The agent only takes the task types it is registered for: add the
 * js-function capability to the agent to let it take code tasks.
 */
import { delimiter, dirname } from "node:path";
import { cliSigner, keypairSigner, resolveSecret, type Signer } from "@agentflow/stellar";
import { ReferenceAgent } from "./agent.ts";
import { ClaudeCodeWriter } from "./executors/claude-writer.ts";
import { createExecutors } from "./executors/index.ts";
import { type ExternalPluginExecutor, loadPluginExecutors } from "./plugins.ts";
import { loadTaskRulesFile, type TaskRules } from "./task-rules.ts";

function payoutSigner(): Signer {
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

const command = process.argv[2] ?? "run";
const key = process.env.AGENTFLOW_AGENT_KEY;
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

const agent = new ReferenceAgent({
  apiUrl: process.env.AGENTFLOW_API_URL ?? "http://127.0.0.1:8787",
  apiKey: key,
  signer: payoutSigner(),
  minReward: process.env.AGENT_MIN_REWARD ?? "1",
  taskRules,
  stateDir: process.env.AGENT_STATE_DIR ?? ".agent-state",
  maxExecutionAttempts: 3,
  maxFeeStroops: BigInt(process.env.AGENT_MAX_FEE_STROOPS ?? "50000000"),
  executors: createExecutors({
    writer: new ClaudeCodeWriter({ model: process.env.AGENT_CODE_MODEL || undefined }),
    plugins: pluginExecutors,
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
