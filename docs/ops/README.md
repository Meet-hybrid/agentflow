# Operational Runbooks

Vendor-agnostic operational runbooks for running AgentFlow API, reconciliation worker, web app, and Soroban escrow monitoring in staging and production environments.

## Runbook Index

| Runbook | When to use |
|---|---|
| [Deploy Runbook](deploy-runbook.md) | Standard releases of `@agentflow/api`, worker, and `@agentflow/web` |
| [Rollback Runbook](rollback-runbook.md) | Aborting or reverting a faulty release safely without losing chain state |
| [Incident Response Playbook](incident-response.md) | Active SEV-1..SEV-4 outages, stuck transactions, RPC failures, or key compromise |
| [Monitoring, Alerts & On-Call Escalation](monitoring-and-alerts.md) | Metrics, alert thresholds, triage steps, and escalation rotations |

## Core Operational Principle

Per [ADR 0001](../adr/0001-chain-is-the-source-of-truth-for-money.md), the **Soroban escrow contract is the source of truth for money**. Off-chain rollbacks or database restores must always be followed by `reconcile` (`apps/api/src/reconcile-cmd.ts`) so PostgreSQL converges cleanly with on-chain state.

## Quarterly Drill Checklist

Run a tabletop or staging drill against these runbooks before every major release:

- [ ] Execute a full deploy on staging following [deploy-runbook.md](deploy-runbook.md).
- [ ] Simulate a bad API build and execute [rollback-runbook.md](rollback-runbook.md) end-to-end.
- [ ] Verify `reconcile --fix` repairs simulated DB drift against testnet escrow events.
- [ ] Trigger a synthetic alert from [monitoring-and-alerts.md](monitoring-and-alerts.md) and confirm on-call paging and escalation timing.
