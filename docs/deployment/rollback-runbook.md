# Rollback Runbook

Use this runbook when a deployment fails post-deploy smoke checks, elevates
error rates, or causes worker/chain reconciliation failures.

## 1. Rollback Triggers

- `/health` fails or returns non-200 for > 2 minutes.
- API 5xx rate exceeds 1% or worker chain-op failures spike.
- Schema/data mismatch detected between API and Postgres.

## 2. Application Rollback (API, Worker, Web, Agent)

1. **Drain & Stop**: Stop `@agentflow/reference-agent` and the `@agentflow/api` worker first so no new submissions or chain ops are queued.
2. **Revert Artifact**: Redeploy the previous known-good release tag / container image for `@agentflow/api` and `@agentflow/web`.
3. **Database Compatibility**:
   - AgentFlow migrations are additive by default; if a migration introduced a breaking column/constraint, apply the corresponding down/forward-fix SQL before starting the previous API build.
4. **Restart & Verify**:
   - Start previous `@agentflow/api` and verify `GET /health` returns `200 OK`.
   - Restart `@agentflow/reference-agent` (it resumes from its `stateDir` checkpoint file).

## 3. Soroban Contract Considerations

A redeploy creates a new contract ID. An [upgrade](../contracts/escrow.md#upgrading-the-contract)
keeps the ID, but takes at least 24 hours, so neither is a quick rollback. Pause the contract to
stop new work in the meantime.
- Do **not** overwrite `deployments/testnet.json` without a verified new contract ID.
- On-chain tasks already funded under the previous `ESCROW_CONTRACT_ID` continue to be reconciled by the worker from chain state.

## 4. Post-Rollback Verification

- Confirm `GET /health` and `GET /metrics` are nominal.
- Run `bash scripts/verify-testnet.sh`.
- Open an incident record following [Incident Response Playbook](incident-response.md).
