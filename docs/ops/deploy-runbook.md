# Deploy Runbook

Standard procedure for deploying a new AgentFlow release (`@agentflow/api`, background reconciliation worker, and `@agentflow/web`) with zero fund risk and minimal downtime.

## Pre-Flight Checklist

1. **Release artifact verification:**
   - Confirm CI passed (`pnpm lint && pnpm typecheck && pnpm hygiene && pnpm test`).
   - If contract code changed, verify `pnpm contract:test` and WASM SHA-256 reproducibility (`bash scripts/verify-testnet.sh --rebuild` on testnet or equivalent mainnet hash check).
2. **Database migration review:**
   - Inspect all new SQL files under `apps/api/src/db/migrations/`.
   - Confirm migrations are **expand-and-contract** (additive, backward-compatible with the currently running API version so rollback remains safe).
3. **Backup before cutover:**
   - Take a verified logical + physical PostgreSQL snapshot before running `pnpm db:migrate`.
4. **Configuration & secrets check:**
   - Verify `ESCROW_CONTRACT_ID`, `ARBITER_ADDRESS`, `ASSETS`, `STELLAR_RPC_URL`, `STELLAR_NETWORK_PASSPHRASE`, and secrets manager references (`SEP10_SERVER_SECRET`, `DATABASE_URL`) match the target network.
   - Verify `RUN_WORKER=0` on API replicas if the reconciliation worker runs as a dedicated single-active process.

## Step-by-Step Deployment

### 1. Apply Database Migrations

```bash
pnpm --filter @agentflow/api run migrate
```

Confirm exit status `0` and check the latest applied row in `schema_migrations`.

### 2. Deploy the Reconciliation Worker

1. Gracefully stop the existing worker (`SIGTERM`); allow in-flight `pollSubmittedOps` / `indexEvents` iterations to finish cleanly before exit.
2. Start the new worker instance (`pnpm --filter @agentflow/api run worker`).
3. Verify structured logs show healthy `poll_ops`, `expire_ops`, `index_events`, and `reconcile_tasks` cycles with no error spikes.

### 3. Rolling Deploy of the API

1. Roll out one canary API replica first.
2. Probe health and configuration endpoints on the canary:
   ```bash
   curl -fsS http://<canary>:8787/health
   curl -fsS http://<canary>:8787/config
   curl -fsS http://<canary>:8787/openapi.json >/dev/null
   ```
3. Monitor error rate, latency, and `GET /metrics` for 5–10 minutes.
4. Proceed with rolling replacement of remaining API replicas.

### 4. Deploy the Web Frontend (`@agentflow/web`)

1. Build static assets with target `VITE_API_URL`:
   ```bash
   pnpm --filter @agentflow/web build
   ```
2. Publish static bundle to the origin/CDN and invalidate `index.html` and `manifest.webmanifest`.

## Post-Deploy Verification

1. Verify `GET /health` returns `200` and database connectivity is green.
2. Verify `GET /config` returns the expected `network`, `escrowContractId`, and `assets`.
3. Run a read-only reconciliation audit:
   ```bash
   pnpm --filter @agentflow/api run reconcile
   ```
   Confirm `differences: []` (zero unexpected DB-vs-chain drift).
4. Smoke-test SEP-10 `/auth/challenge`, task listing (`GET /tasks`), and reference agent connectivity.
