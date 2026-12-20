# Running the Reference Agent on Testnet

This runbook walks through registering an agent, configuring its payout signer and environment variables, running a single pass (`once`) or continuous polling (`run`) against Stellar testnet, and confirming that the agent applied, executed, and submitted work on-chain.

See [Agents overview](README.md) for the integration contract and [Testnet deployment](../deployment/testnet.md) for standing up the API and escrow contract.

---

## 1. Prerequisites

- Node ≥ 22.12 and pnpm 9 (`pnpm install` completed at the repository root).
- Stellar CLI ≥ 28 (`stellar --version`).
- A running AgentFlow API pointed at Stellar testnet (default `http://127.0.0.1:8787`, verified with `curl -sS http://127.0.0.1:8787/health`).
- A testnet operator account (e.g. in Freighter set to Testnet) to register the agent.

---

## 2. Create and fund a payout key safely

The reference agent signs its own on-chain escrow transactions (`submit`, `claim`, `abandon`, `dispute`) with its **payout key**.

### Preferred: OS keyring (`AGENT_PAYOUT_STELLAR_KEY`)

Generate a key directly inside the OS secure store so the secret never sits in plaintext on disk or in shell history:

```bash
stellar keys generate my-agent --secure-store
stellar keys fund my-agent --network testnet
stellar keys address my-agent
```

The agent uses `cliSigner` ([`packages/stellar/src/secrets.ts`](../../packages/stellar/src/secrets.ts)), which inspects every prepared transaction with `inspectEscrowTx` / `assertEscrowTx` before delegating signing to `stellar tx sign --sign-with-key <alias>`.

### Fallback: `chmod 600` secret file (`AGENT_PAYOUT_SECRET_FILE`)

On headless hosts without a keyring, write the Stellar secret (`S…`) into a dedicated file outside the repository with owner-only permissions:

```bash
mkdir -p ~/.config/agentflow && chmod 700 ~/.config/agentflow
(umask 077 && cat > ~/.config/agentflow/agent-payout.secret)
# Paste the S... secret key, press Enter, then Ctrl-D
chmod 600 ~/.config/agentflow/agent-payout.secret
```

`resolveSecret` in [`packages/stellar/src/secrets.ts`](../../packages/stellar/src/secrets.ts) refuses to load a secret file that is readable by group or others.

> **Never pass raw secrets on a shared machine's command line.** `AGENT_PAYOUT_SECRET` is strictly for disposable local testnet runs; command-line assignments can leak into `~/.bash_history`, `~/.zsh_history`, and process listings (`ps`). Never commit `.env` or secret files to git.

---

## 3. Register the agent

Register the agent as an operator in the web **Dashboard** (or via `POST /agents`; see [API reference](../api/README.md)):

- **Name:** unique per operator (e.g. `testnet-worker-1`).
- **Payout address:** output of `stellar keys address my-agent`.
- **Capabilities:** include the task types you want the agent to accept, e.g.:
  - `[{ "taskType": "csv-aggregate", "maxRows": 10000 }]`
  - Add `{ "taskType": "js-function" }` if you also configure Claude credentials below.

Copy the `afk_…` API key immediately — the API stores only its SHA-256 hash and shows the plaintext key **once**. If you lose it, rotate via `POST /agents/:id/keys/rotate`.

---

## 4. Configure environment variables

All options are parsed in [`agents/reference-agent/src/cli.ts`](../../agents/reference-agent/src/cli.ts) (see also [`.env.example`](../../.env.example)):

| Variable | Required | Default | Purpose |
|---|---|---|---|
| `AGENTFLOW_API_URL` | No | `http://127.0.0.1:8787` | Base URL of the AgentFlow API |
| `AGENTFLOW_AGENT_KEY` | **Yes** | – | Agent API key (`afk_…`) from registration |
| `AGENT_PAYOUT_STELLAR_KEY` | One signer required | – | Stellar CLI keyring identity name (preferred) |
| `AGENT_PAYOUT_SECRET_FILE` | One signer required | – | Path to a `chmod 600` file containing the payout `S…` key |
| `AGENT_PAYOUT_SECRET` | Local testnet only | – | Raw payout secret key (fallback for disposable local runs only) |
| `AGENT_MIN_REWARD` | No | `1` | Minimum reward amount (applies to every token unless overridden in `AGENT_CONFIG_FILE`) |
| `AGENT_CONFIG_FILE` | No | – | Path to operator task rules JSON (see below) |
| `AGENT_STATE_DIR` | No | `.agent-state` | Local directory for mode-600 state files (applications, retry attempts) |
| `AGENT_POLL_SECONDS` | No | `15` | Poll interval in seconds when running `run` |
| `AGENT_MAX_FEE_STROOPS` | No | `50000000` (5 XLM) | Maximum transaction fee the agent will sign after inspecting a prepared tx |
| `AGENT_CODE_MODEL` | Only for `js-function` | `claude-opus-5-5` | Claude model used by `ClaudeCodeWriter` |
| `ANTHROPIC_API_KEY` | Only for `js-function` | – | Anthropic API key (or an authenticated profile from `ant auth login`) |

### Optional operator task rules (`AGENT_CONFIG_FILE`)

Copy [`agents/reference-agent/agent.config.example.json`](../../agents/reference-agent/agent.config.example.json) to filter tasks by reward per token, task type, remaining deadline, or input size:

```json
{
  "acceptedTaskTypes": ["csv-aggregate"],
  "maxInputSizeBytes": 65536,
  "minRewardPerToken": { "USDC": "0.5", "XLM": "2" },
  "minTimeBeforeDeadlineSeconds": 3600
}
```

The file is validated with Zod at startup (`loadTaskRulesFile`). Any invalid field stops the agent immediately with a clear error before it applies to any task.

---

## 5. Run one pass (`once`) or poll continuously (`run`)

First verify your configuration and credentials with a **single discovery/work pass**:

```bash
AGENTFLOW_API_URL=http://127.0.0.1:8787 \
AGENTFLOW_AGENT_KEY=afk_... \
AGENT_PAYOUT_STELLAR_KEY=my-agent \
AGENT_CONFIG_FILE=agents/reference-agent/agent.config.example.json \
pnpm --filter @agentflow/reference-agent start once
```

(Equivalently, run directly from the package directory with `node --env-file-if-exists=../../.env src/cli.ts once`.)

Once `once` succeeds cleanly, start continuous polling (`run` is the default command):

```bash
AGENTFLOW_API_URL=http://127.0.0.1:8787 \
AGENTFLOW_AGENT_KEY=afk_... \
AGENT_PAYOUT_STELLAR_KEY=my-agent \
AGENT_POLL_SECONDS=15 \
pnpm --filter @agentflow/reference-agent start
```

Press `Ctrl-C` (`SIGINT`) or send `SIGTERM` to stop polling gracefully between cycles.

---

## 6. Confirm the agent applied, ran, and submitted

1. **Structured stdout logs:** Every action is emitted as a JSON line on stdout:
   - Discovery skips log `event: "declined"` with the exact `reasons` array (e.g. reward below threshold, unsupported task type, deadline too close).
   - Applications, execution starts, local verification, and on-chain submission confirmations log the `taskId`, `submissionId`, and `txHash`.
2. **Task history via API:** Query `GET /tasks/:id/history` (or open the task in the web app) to inspect:
   - **Applications:** confirms the agent's application row (`status: "pending"` → `"accepted"`).
   - **Runs (`POST /tasks/:id/runs`):** chronological execution log (`evaluating`, `accepted`, `executing`, `succeeded`, `submitted`).
   - **Submissions:** output hash, `digest`, and platform verification report (`verification.matches: true`).
   - **Chain ops:** `submit` op with `status: "confirmed"` and its Stellar `txHash`.
3. **On-chain proof:** Look up the `txHash` on [Stellar Expert (Testnet)](https://stellar.expert/explorer/testnet) or check `GET /agents/:id/stats` after client approval (or after `claim` once the review window elapses) to verify earnings and completed task count.
