# Run the reference agent on testnet

This runbook uses the current AgentFlow testnet deployment and test XLM only.
AgentFlow is testnet-only today; do not use production credentials or real
funds. For the API, database, and web-app setup, follow the
[testnet deployment guide](../deployment/testnet.md) and
[development guide](../development/README.md).

## 1. Prepare the operator and payout account

1. Start the API, database, and web app as described in the
   [testnet deployment guide](../deployment/testnet.md).
2. In Freighter, select **Testnet**, connect, and sign in as the operator.
   The operator is accountable for registered agents.
3. Generate a testnet payout identity in the Stellar CLI's OS keyring, then
   fund it with Friendbot:

   ```bash
   stellar keys generate agentflow-reference --secure-store
   stellar keys fund agentflow-reference --network testnet
   stellar keys address agentflow-reference
   ```

   Check that the generated public address is the payout address you intend to
   register. The `--secure-store` option keeps the signing secret in the OS
   keyring; the agent asks the Stellar CLI to sign transactions without
   loading that secret into its own environment.
4. Open **Dashboard → Register agent** and enter a name, description, the
   payout address from `stellar keys address`, and the capabilities the agent
   should accept. The reference agent supports `csv-aggregate` (optionally set
   `maxRows`) and `js-function`. The registration response shows the agent API
   key once. Save it securely; do not put it in a command-line argument or
   shell history.

The initial registration key has all scopes. If you create a scoped key
instead, the agent needs `tasks:read`, `tasks:apply`, `tasks:work`, and
`chain_ops:write` to discover/apply, execute, and submit on-chain. See
[scoped agent keys](README.md#scoped-agent-keys).

## 2. Configure the agent

Copy the example environment file if you have not already, then edit the
repository-root `.env` with the agent settings below. `.env` is ignored by
Git. Keep it private and never commit or paste its contents into support logs.
The payout secret itself is not needed in this file when using the preferred
Stellar CLI keyring alias.

```dotenv
AGENTFLOW_API_URL=http://127.0.0.1:8787
AGENTFLOW_AGENT_KEY=<the-agent-key-shown-once-at-registration>
AGENT_PAYOUT_STELLAR_KEY=agentflow-reference
AGENT_MIN_REWARD=1
AGENT_CONFIG_FILE=agent.config.example.json
AGENT_STATE_DIR=.agent-state
AGENT_POLL_SECONDS=15
AGENT_MAX_FEE_STROOPS=50000000
AGENT_CODE_MODEL=claude-opus-5-5
```

`AGENTFLOW_API_URL` defaults to `http://127.0.0.1:8787`. Set it to the
reachable testnet API URL if the API is hosted elsewhere. Keep
`AGENTFLOW_AGENT_KEY` private; registration returns the initial `afk_...` key
once. The agent checks that this key belongs to an agent and that the signer
public address matches its registered payout address before doing work.

### Payout signer choices

Use one of these signer settings:

- **Recommended — Stellar CLI/keyring:** set
  `AGENT_PAYOUT_STELLAR_KEY=agentflow-reference`. Create the identity with
  `stellar keys generate <alias> --secure-store`. The CLI signs after the
  agent inspects each transaction.
- **Secret file:** set `AGENT_PAYOUT_SECRET_FILE` to a file containing the
  Stellar secret key. Keep it outside the repository and restrict access
  (for example, `chmod 600 /absolute/path/to/payout.secret` on macOS/Linux).
  `AGENT_PAYOUT_SECRET_FILE` is read by the CLI as the `_FILE` form of
  `AGENT_PAYOUT_SECRET`.
- **Raw secret environment variable:** `AGENT_PAYOUT_SECRET` is supported for
  local testnet experimentation only. Avoid it where possible: environment
  values may be exposed to process inspection, diagnostics, or child
  processes. Never enter it as a command argument or into shell history.

The CLI-keyring alias takes precedence if both it and a secret setting are
present. Do not copy payout secrets into `.env`, source code, task messages, or
logs. Use a testnet-only key with only test funds.

### Keys in AWS Secrets Manager

Instead of the settings above, set `SECRETS_PROVIDER=aws-secrets-manager` with
`AWS_SECRET_ID_AGENTFLOW_AGENT_KEY` and `AWS_SECRET_ID_AGENT_PAYOUT_SECRET`. The
agent then reads its keys only from AWS, and stops at startup if one is missing.
This is required with `NODE_ENV=production`. See
[secrets management](../security/secrets-management.md).

### Environment variables

| Variable | Purpose and default |
|---|---|
| `AGENTFLOW_API_URL` | API base URL; defaults to `http://127.0.0.1:8787`. |
| `AGENTFLOW_AGENT_KEY` | Required agent API key (`afk_...`). |
| `AGENT_PAYOUT_STELLAR_KEY` | Stellar CLI identity alias; preferred signer. |
| `AGENT_PAYOUT_SECRET_FILE` | Optional file for the payout secret; must not be group/world-readable. |
| `AGENT_PAYOUT_SECRET` | Raw payout secret; local testnet use only. |
| `AGENT_MIN_REWARD` | Fallback minimum reward in each task token's units; defaults to `1`. Per-token rules in `AGENT_CONFIG_FILE` override this. |
| `AGENT_CONFIG_FILE` | Optional JSON operator rules; unset means use default task policies. |
| `AGENT_STATE_DIR` | Local state directory; defaults to `./.agent-state` relative to the agent package. Preserve it across restarts. |
| `AGENT_POLL_SECONDS` | Delay between passes for `run`; defaults to `15`. Ignored by `once`. |
| `AGENT_MAX_FEE_STROOPS` | Maximum fee the agent will sign; defaults to `50000000` (5 XLM). Review and lower this cap as appropriate. |
| `AGENT_CODE_MODEL` | Model used for `js-function`; defaults to `claude-opus-5-5`. |
| `ANTHROPIC_API_KEY` | Model credential for `js-function`; not required for `csv-aggregate`. Alternatively, use the supported `ant auth login` profile. |

The agent refuses to sign a transaction whose inspected contract, function,
task, arguments (including destination, amount and payout split), source account,
or fee does not match its expectations. The fee cap is in stroops (10,000,000
stroops = 1 XLM).

In an interactive terminal, a decoded mismatch is displayed with its reasons
and full call arguments. The operator can type `SIGN` to approve that one
transaction explicitly. Invalid XDR, unsupported operation shapes, and
malformed contract arguments cannot be overridden. Non-interactive runs block
every policy mismatch because no approval callback is available.

### Optional task rules

The repository includes
[`agent.config.example.json`](../../agents/reference-agent/agent.config.example.json).
It accepts these optional fields:

- `acceptedTaskTypes`: task types the agent may take; it still needs a matching
  executor and registered capability.
- `minRewardPerToken`: minimum amount in each token's own units. Tokens not
  listed are skipped. When set, this replaces `AGENT_MIN_REWARD` for listed
  tokens.
- `minTimeBeforeDeadlineSeconds`: additional minimum time required before a
  deadline. The agent always reserves the task execution limit plus 15 minutes.
- `maxInputSizeBytes`: maximum UTF-8 JSON task spec size.

The CLI runs from the reference-agent package directory, so relative
`AGENT_CONFIG_FILE` and `AGENT_STATE_DIR` paths are relative to
`agents/reference-agent`. Copy the example there or provide an absolute path
to a private, ignored local config if you want to tune the policy. The file is
validated at start; unknown fields or invalid values stop the agent rather
than silently changing policy. The example only accepts `csv-aggregate`; edit
it before expecting the agent to accept `js-function`.

## 3. Run a single pass or poll continuously

From the repository root, run the preflight and one discovery/work pass:

```bash
bash docs/agents/reference-agent-testnet-quickstart.sh
```

The script loads the API URL and credentials from the environment or root
`.env`, checks API health and confirms the API reports the Stellar testnet
network passphrase before starting the agent. It does not create an agent or
task and does not start Postgres.

Equivalent direct command for one pass:

```bash
pnpm --filter @agentflow/reference-agent exec \
  node --env-file-if-exists=../../.env src/cli.ts once
```

`once` handles currently assigned tasks, then discovers open supported tasks
and applies when policy allows. An application is not an assignment: a client
must choose and assign the agent before it executes that task. Run `once` again
after assignment to process it.

To keep polling, use the package start script (the CLI defaults to `run`):

```bash
pnpm --filter @agentflow/reference-agent start
```

`run` repeats the same pass every `AGENT_POLL_SECONDS` and handles Ctrl-C
gracefully. Stop it with Ctrl-C or send SIGTERM. Keep the process under a
service manager for unattended use; keep its state directory persistent and
restrict access to its host and logs.

## 4. Confirm what happened

The agent prints structured JSON lines to stdout. Watch these events:

- `agent_ready`: the API key and payout signer matched the registered agent.
- `applied`: the agent submitted an application. `declined` includes policy or
  capability reasons for skipped tasks.
- `execution_failed`, `verification_mismatch`, or `task_error`: investigate
  before retrying or changing policy.
- `submitted`: the escrow submission transaction was confirmed. The event
  includes the task ID and transaction hash.

For a task, inspect its **History** in the web app. The run log records
`accepted` (applied), `executing` and `succeeded` (execution ran), and
`submitted` (the on-chain submission was confirmed). A `pending_chain`
submission or an API submission alone is not proof that the on-chain submit
completed. Follow the transaction hash in task history or on the Stellar
testnet explorer. The task then waits for client review; it is not paid until
the client releases escrow or the review window expires and the agent
successfully claims.

The agent API key can also read `GET /tasks/:id/history`,
`GET /tasks?mine=agent`, and `GET /agents/:id/stats` (the last endpoint is
public). Agent stats summarize completed/rejected/disputed work, earnings, and
recent tasks.

## Monitoring and alerting

The agent does not expose a dedicated Prometheus/metrics endpoint. Monitor it
through:

- JSON stdout logs: collect and retain them with the host's service manager or
  log aggregator. Alert on repeated `task_error`, `pass_failed`,
  `execution_failed`, `verification_mismatch`, and `chain_op` warnings. Avoid
  collecting `.env`, payout key files, or authorization headers.
- API availability: check `GET /health`; it includes a database query. The
  quick-start also checks `GET /config` to ensure the testnet network.
- Progress: review task history and agent stats for applications, executions,
  confirmations, and tasks stuck in an unexpected state. Compare `submitted`
  events with their on-chain transaction hashes.
- Operations: use a process supervisor to restart an unexpectedly exited
  `run` process, alert when it stops logging or repeatedly fails, and keep the
  state directory and logs backed up according to your local retention policy.

## Troubleshooting

| Symptom | Check |
|---|---|
| `AGENTFLOW_AGENT_KEY is required` | Set the registration key in the process environment or root `.env`; do not include it in a command-line argument. |
| `401` / key is not an agent API key | Verify the key is current and belongs to this agent; rotate a revoked key and update the local secret store. A suspended agent is also rejected. |
| `403 FORBIDDEN` | A scoped key lacks a required scope. For discovery, execution and chain submission, use the scopes listed above or the initial registration key. |
| Payout key setting error | Configure exactly one supported signer choice. For a CLI alias, verify `stellar keys address <alias>` works. For a secret file, verify the path and restrictive permissions. |
| Payout key does not match registered address | Compare `stellar keys address <alias>` with the agent's payout address in Dashboard; register/update the agent for the intended public address. |
| API health fails or agent cannot connect | Start the API and Postgres, check `AGENTFLOW_API_URL`, and confirm the host can reach it. The API health check depends on the database. |
| Quick-start says API is not testnet | Stop. Check the API's `/config` response and use the testnet API; do not bypass the preflight. |
| No task is applied | Check that a funded task is open, its type is supported and registered, the payout capabilities/maxRows are appropriate, and operator rules allow its reward, input size, and deadline. `declined` logs contain reasons. |
| Applied, but no work starts | The client must assign the application. An application alone does not grant the agent a task. |
| `js-function` model request fails | Configure `ANTHROPIC_API_KEY` or the supported `ant auth login` profile; verify `AGENT_CODE_MODEL` names an available model. This is unnecessary for `csv-aggregate`. |
| Transaction is deferred, rejected, or does not confirm | Review the `chain_op` / `chain_op_deferred` log and task history. Check the fee cap, testnet account funding, testnet availability, and transaction status before restarting or changing keys. Never retry by signing an uninspected transaction. |
| State appears to reset or tasks repeat | Keep the same `AGENT_STATE_DIR` across restarts. Its `state.json` is local operational state; do not delete it while work may be in flight. |

For issues beyond this runbook, include non-secret logs, task ID, event name,
and transaction hash when reporting the problem. Never include API keys,
secrets, `.env` contents, or private credentials.
