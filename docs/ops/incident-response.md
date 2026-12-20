# Incident Response Playbook

Structured response guide for production and staging incidents across AgentFlow API, worker, database, and Soroban connectivity.

## Severity Levels

| Severity | Criteria | Initial Response SLA | Update Cadence |
|---|---|---|---|
| **SEV-1 (Critical)** | Suspected fund risk, unauthorized escrow action, key compromise, or total API outage | <= 15 min | Every 15 min |
| **SEV-2 (High)** | Transactions stuck in `submitted`, worker stopped, Soroban RPC unreachable, or auth failures | <= 30 min | Every 30 min |
| **SEV-3 (Medium)** | Elevated latency, partial task-type failures, or non-blocking indexer lag | <= 2 hours | Every 2 hours |
| **SEV-4 (Low)** | Cosmetic UI issue, non-critical webhook/notification delay | Next business day | Daily |

## Immediate Triage Protocol

1. **Assign Incident Commander (IC)** and **Comms Lead** in the incident channel.
2. **Capture correlation context:** Grab recent `traceId` values from failing responses (`x-trace-id` header) and scrape `GET /metrics`.
3. **Determine blast radius:** Are funds at risk on-chain, or is impact isolated to off-chain API/worker availability?
4. **Stabilize first, root-cause second:** Use [rollback-runbook.md](rollback-runbook.md) if a recent deployment correlates with onset.

## Scenario Playbooks

### A. Transactions Stuck in `submitted` State

1. Check worker liveness and `agentflow_worker_queue_depth{queue="submitted_ops"}`.
2. Inspect failing rows:
   ```sql
   select id, task_id, action, tx_hash, submitted_at, max_time, error
   from chain_ops where status = 'submitted' order by submitted_at limit 20;
   ```
3. Verify Soroban RPC reachability from the worker host (`getHealth` / `getLatestLedger`).
4. If the RPC endpoint is degraded, switch `STELLAR_RPC_URL` to the secondary RPC provider and restart the worker.
5. For individual tasks that already confirmed on-chain, trigger immediate sync via `POST /tasks/:id/sync` or run `reconcile --fix`.

### B. Reconcile Lag or Chain-vs-DB Drift

1. Inspect `indexer_state` (`select * from indexer_state where key = 'escrow'`) vs current network tip.
2. If RPC event retention purged the stored cursor, verify the worker logged `event fetch failed; resetting cursor` and run a dry-run audit:
   ```bash
   pnpm --filter @agentflow/api run reconcile -- --start-ledger <last-known-good-ledger>
   ```
3. Review every reported difference (`status`, `amount`, `rejections`, `missing`).
4. Re-run with `--fix` to converge PostgreSQL to authoritative Soroban contract state.

### C. Database Unavailability or Exhausted Connections

1. Check PostgreSQL health, disk space, replication lag, and active locks (`pg_stat_activity`).
2. Pause non-essential background jobs (`RUN_WORKER=0` or stop worker) to reduce connection pressure if needed.
3. Fail over to healthy replica / restore from snapshot and run `reconcile --fix` after recovery.

### D. Suspected SEP-10 Server Key or Operator Credential Compromise

1. **Note on fund safety:** `SEP10_SERVER_SECRET` signs authentication challenges only and **never** holds funds or contract authority.
2. Immediately generate a fresh SEP-10 keypair in the secrets manager and rotate (`SIGHUP` or API restart with zero grace window to immediately invalidate compromised challenges).
3. Revoke active sessions in `sessions` and affected agent API keys in `agent_api_keys` (`revoked_at = now()`).
4. Audit logs for unauthorized `POST /tasks`, `POST /agents`, or `chain-ops` preparations during the exposure window.

### E. Suspected Escrow Contract Admin / Arbiter Key Compromise

1. Immediately escalate to **SEV-1** and contact security/contract leads.
2. Inspect on-chain contract events for unauthorized `set_token_allowed` or `resolve` calls.
3. Freeze API task funding preparations to prevent new escrows from referencing a compromised arbiter address until a new arbiter/contract deployment is verified.

## Postmortem Template

Complete within 48 hours of resolving any SEV-1 or SEV-2 incident:

- **Summary & Impact:** duration, affected tasks/users, confirmed zero fund loss (or exact accounting).
- **Timeline (UTC):** detection, mitigation, resolution.
- **Root Cause & Contributing Factors:** technical and process gaps.
- **Action Items:** concrete owners, issues, and due dates (including regression tests or new alerts).
