# Incident Response Playbook & Monitoring Guide

## 1. Monitoring & Alert Thresholds

| Signal | Source | Warning | Critical | Action |
| --- | --- | --- | --- | --- |
| API Health | `GET /health` | 1 failed probe | 3 consecutive failures | Page primary on-call; check DB & RPC. |
| 5xx Error Rate | `GET /metrics` (`http_requests_total`) | > 0.5% over 5m | > 2% over 5m | Inspect logs; evaluate [Rollback Runbook](rollback-runbook.md). |
| Worker Chain-Op Backlog | `chain_ops` `submitted` age | > 2 min | > 10 min | Check Stellar RPC reachability and worker logs. |
| Agent Execution Failures | ReferenceAgent structured JSON logs | > 3 consecutive failures | Agent stalled | Inspect `stateDir` checkpoint & API errors. |

## 2. Severity & On-Call Escalation

- **SEV-1 (Critical)**: Production/testnet outage, stuck funds, or security/key compromise.
  - **Response SLA**: 15 minutes.
  - **Escalation**: Primary On-Call -> Platform Lead -> Security/Contract Maintainer.
- **SEV-2 (High)**: Degraded RPC latency, elevated 5xx, or worker reconciliation lag.
  - **Response SLA**: 30 minutes.
  - **Escalation**: Primary On-Call -> API/Infra Maintainer.
- **SEV-3 (Medium)**: Non-blocking test/CI failure or single-agent transient error.
  - **Response SLA**: Next business day.

## 3. Triage & Mitigation Steps

1. **Assess Blast Radius**: Check `GET /health`, `GET /metrics`, and recent deployments.
2. **Isolate**: Pause automated agent loops or cron jobs if bad tasks/txs are being generated.
3. **Inspect Chain State**: Run `bash scripts/verify-testnet.sh` and compare on-chain task state against DB `tasks` / `chain_ops`.
4. **Recover**:
   - For transient RPC outages: worker & `ApiClient` retry automatically with exponential backoff.
   - For bad releases: follow [Rollback Runbook](rollback-runbook.md).
   - For stuck on-chain disputes: arbiter resolves via `resolve` / `settle_dispute_after_timeout`.
5. **Post-Mortem**: File a blameless incident summary and regression test within 48 hours.
