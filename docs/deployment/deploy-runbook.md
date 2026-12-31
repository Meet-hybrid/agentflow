# Deploy Runbook

This runbook covers deploying AgentFlow (`@agentflow/api`, `@agentflow/web`,
`@agentflow/reference-agent`, and the Soroban escrow contract) to a staging or
testnet environment.

## 1. Pre-Deploy Checklist

- Verify CI is green on `main` (`pnpm lint`, `pnpm typecheck`, `pnpm test`, `cargo test --locked`).
- Confirm non-secret configuration is populated; secret values remain in the
  configured secrets manager, not `.env`:
  - `DATABASE_URL` (PostgreSQL 16+)
  - `ESCROW_CONTRACT_ID` and `ARBITER_ADDRESS`
  - `STELLAR_RPC_URL` and `STELLAR_NETWORK_PASSPHRASE`
  - `ASSETS` JSON allowlist
  - `SECRETS_PROVIDER` and the required `AWS_SECRET_ID_*` identifiers (see
    [Secrets management](../security/secrets-management.md))
- Run operational script self-checks:
  ```bash
  bash scripts/test-ops.sh
  ```

## 2. Database Migration

Run idempotent schema migrations before starting the new API/worker version:

```bash
pnpm --filter @agentflow/api run migrate
```

## 3. Contract Verification / Build

Verify the deployed contract WASM matches the checked-in `deployments/testnet.json`
hash. The contract on `main` may be ahead of the deployed one: CI rebuilds the
commit recorded as `sourceCommit`, not the current source. Before relying on a new
contract feature, redeploy from `main` with `scripts/deploy-testnet.sh`, which records
the new contract, hash and commit, then commit `deployments/testnet.json` (step by
step: [Redeploy the testnet contract](testnet-redeploy.md)):

```bash
cd contracts
cargo test --locked
stellar contract build --locked
bash ../scripts/verify-testnet.sh
```

## 4. Service Rollout

1. Build workspace artifacts:
   ```bash
   pnpm build
   pnpm --filter @agentflow/web build
   ```
2. Start or restart `@agentflow/api` (API + background reconciliation worker) and wait for `/health` (`200 OK`).
3. Start `@agentflow/web` and verify `/openapi.json` and web UI load.
4. Start `@agentflow/reference-agent` with `SECRETS_PROVIDER=aws-secrets-manager`
   and its AWS secret IDs. It loads the agent API key and payout signing key
   from AWS at startup and fails if either is unavailable.

## 5. Post-Deploy Smoke Checks & Drill

- `GET /health` returns `{ "ok": true }`.
- `GET /metrics` exposes Prometheus counters/histograms.
- Run `bash scripts/verify-testnet.sh` (read-only on-chain check).
- See [Rollback Runbook](rollback-runbook.md) if any smoke check fails.
