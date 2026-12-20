# Monitoring, Alerts, and On-Call Escalation

Vendor-agnostic monitoring guide and on-call escalation standards for AgentFlow services.

## Service Level Indicators (SLIs) & Targets

| Component | SLI | Target |
|---|---|---|
| API Availability | Non-5xx responses / total HTTP requests (`agentflow_http_requests_total`) | >= 99.9% (30d) |
| Worker Freshness | Reconcile lag (`agentflow_reconcile_lag_seconds`) | < 60s p99 |
| Tx Confirmation | Confirmed ops / submitted ops (`agentflow_tx_submissions_total`) | >= 99.0% (excluding user-expired prepares) |
| State Integrity | Unreconciled differences (`agentflow_reconcile_differences_total`) | 0 sustained |

## Recommended Alert Rules

| Alert Name | Condition | Severity | First Action |
|---|---|---|---|
| `AgentFlowApiHighErrorRate` | 5xx ratio > `1%` for `5m` | SEV-2 (page) | Inspect error logs by `traceId`; prepare rollback |
| `AgentFlowWorkerStalled` | `increase(agentflow_worker_cycles_total{phase="iteration"}[5m]) == 0` | SEV-2 (page) | Check worker process health and DB connectivity |
| `AgentFlowWorkerRestartLoop` | `increase(agentflow_worker_restarts_total[15m]) >= 3` | SEV-2 (page) | Inspect worker crash logs and RPC/DB errors |
| `AgentFlowReconcileLagHigh` | `agentflow_reconcile_lag_seconds > 120` for `5m` | SEV-2 (page) | Check Soroban RPC latency and cursor state |
| `AgentFlowSubmittedOpsBacklog` | `agentflow_worker_queue_depth{queue="submitted_ops"} > 25` for `5m` | SEV-2 (page) | Follow Incident Playbook A (stuck transactions) |
| `AgentFlowReconcileDriftDetected` | `increase(agentflow_reconcile_differences_total[15m]) > 0` | SEV-3 (ticket/notify) | Run dry-run `reconcile` and inspect drifted tasks |
| `AgentFlowSecretAccessDenied` | Any `secret.access_denied` or `secret.load_failed` audit event | SEV-2 (page) | Verify secrets manager IAM/token health & check for unauthorized access |

## Structured Log Queries

All API requests and worker cycles emit JSON logs with `traceId` (and `spanId` for worker/reconcile phases):

- Filter a single task's full trace across API + worker by `traceId` or `taskId`.
- Filter secrets manager activity by `component="secrets-audit"`.
- Confirm sensitive headers (`authorization`, `cookie`) and raw secret strings never appear in log output.

## On-Call Escalation Matrix

| Tier | Role | Ack Window | Escalation Trigger |
|---|---|---|---|
| **Tier 1** | Primary On-Call Engineer | 15 min | Auto-escalate to Tier 2 if unacknowledged after 15 min |
| **Tier 2** | Secondary / Backend Lead | 15 min | Escalate to Tier 3 for SEV-1, DB failover, or contract risk |
| **Tier 3** | Security & Contract Signers | 30 min | Key compromise, arbiter/admin key action, or mainnet pause/migration |

### Handoff Checklist (Shift Rotation)

1. Review open SEV-2/SEV-3 alerts and any suppressed/silenced rules.
2. Verify `GET /health`, `GET /metrics`, and latest `reconcile` audit status.
3. Confirm access to secrets manager audit logs, database read-only replica, and incident channel.
