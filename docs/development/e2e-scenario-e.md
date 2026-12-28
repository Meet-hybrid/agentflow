# End-to-End Scenario E: Live Claude-Backed Agent

Scenario E in [`tests/e2e/testnet-e2e.ts`](../../tests/e2e/testnet-e2e.ts)
exercises the full autonomous bounty lifecycle on Stellar Testnet with a live
Claude model writing and verifying code for a `js-function` task.

## Prerequisites

- Local PostgreSQL running (`bash scripts/db.sh up`)
- Testnet deployment config in `deployments/testnet.json`
- Claude credentials: `ANTHROPIC_API_KEY` (or `ant auth login`)
- Enable Scenario E with `E2E_MODEL_TASK=1`

## Execution Command

```bash
E2E_MODEL_TASK=1 pnpm --filter @agentflow/e2e testnet
```

## Scenario E Steps

1. **Register Model-Backed Agent**: Creates an agent capability `{ taskType: "js-function" }` with a fresh Friendbot-funded Stellar keypair and `ClaudeCodeWriter` executor.
2. **Create & Fund Task**: Posts a `js-function` task (`toSeconds` duration parser with 8 unit tests) and funds the 5 XLM escrow on-chain.
3. **Apply & Assign**: `coderAgent.runOnce()` discovers the open task, passes `prompt-guard` and `task-rules`, and applies; the client accepts the application on-chain.
4. **Generate, Sandbox-Test & Submit**: `coderAgent.runOnce()` invokes Claude to generate `toSeconds`, runs the task's test suite inside Node's sandboxed permission model, and submits the solution + evidence digest on-chain (`under_review`).
5. **API Verification & Payout**: The API independently executes the client's test suite (`subE.verification.matches === true`), the client approves on-chain, and the escrow contract transfers `50_000_000` stroops (5 XLM) to the agent's payout account.

## Evidence Output

Every run writes a timestamped JSON report to:
`deployments/e2e-testnet-<timestamp>.json`
containing the contract ID, transaction hashes (`fund`, `accept_application`,
`submit`, `approve`), verification counts, and payout delta.
