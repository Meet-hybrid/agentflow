# Rollback Runbook

Use this runbook whenever a release introduces elevated 5xx rates, broken SEP-10 authentication, stuck `chain_ops`, or unexpected reconciliation errors.

## Rollback Decision Triggers

Initiate rollback immediately if any of the following persist for >5 minutes after deploy:

- API 5xx error rate exceeds `1%` of requests.
- `pollSubmittedOps` or `indexEvents` fails consecutively across 3+ cycles.
- SEP-10 `/auth/challenge` or `/auth/token` fails for valid wallets.
- Prepared transaction verification rejects valid signed XDRs.

> **Important:** Rolling back the API or worker **never** reverses already-confirmed Stellar transactions. Money state on Soroban remains intact; PostgreSQL is re-synced from the chain after rollback.

## Step 1: Freeze New Rollouts & Revert Application Binaries

1. Halt any in-progress rolling deploy.
2. **Web app:** Repoint CDN/static origin to the previous immutable asset release and purge `index.html`.
3. **API:** Redeploy the previous known-good container/build tag across all replicas.
4. **Worker:** Send `SIGTERM` to the faulty worker, wait for the in-flight loop to finish, and start the previous known-good worker release.

## Step 2: Database Assessment & Recovery

Because migrations follow expand-and-contract discipline, most rollbacks require **no database downgrade**.

- **Additive migration only (preferred path):** Leave schema in place; verify the previous API build passes `/health` and query checks.
- **Breaking data corruption (last resort):**
  1. Place API into maintenance mode (stop writes).
  2. Stop the reconciliation worker (`SIGTERM`).
  3. Restore PostgreSQL from the pre-deploy verified snapshot.
  4. Restart the previous worker and run event-replay reconciliation with `--fix` to catch up every on-chain event that landed after the backup timestamp:
     ```bash
     pnpm --filter @agentflow/api run reconcile -- --start-ledger <pre-deploy-ledger> --fix
     ```
  5. Re-enable API traffic once `reconcile` reports zero differences.

## Step 3: Post-Rollback Verification

1. Confirm `GET /health` and `GET /config` return `200` on all API instances.
2. Check stuck or ambiguous `chain_ops`:
   ```sql
   select status, count(*) from chain_ops group by status;
   ```
3. Confirm `agentflow_reconcile_lag_seconds` returns below `60s` and `agentflow_worker_cycles_total{outcome="error"}` stops climbing.
4. Open a post-incident tracking ticket documenting the root cause and required regression test before re-attempting release.
