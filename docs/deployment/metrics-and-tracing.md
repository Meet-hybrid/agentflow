# Metrics & Tracing Runbook

AgentFlow exposes Prometheus-formatted metrics at `GET /metrics` and emits structured JSON logs with `traceId` and `spanId` correlation across task lifecycle and reconciliation operations.

## Exposed Metrics

| Metric | Type | Labels | Description |
| --- | --- | --- | --- |
| `agentflow_reconcile_cycles_total` | Counter | `mode` (`worker` \| `manual`) | Total reconciliation cycles executed. |
| `agentflow_reconcile_differences_total` | Counter | — | DB vs on-chain state differences detected. |
| `agentflow_reconcile_lag_ledgers` | Gauge | — | Latest RPC ledger minus the prior indexed page tip, or the first scan ledger. |
| `agentflow_reconcile_duration_seconds` | Histogram | — | Reconciliation cycle latency distribution. |
| `agentflow_tx_submissions_total` | Counter | `outcome` (RPC send status in lowercase, confirmed, failed or expired) | Transaction lifecycle outcomes. |
| `agentflow_worker_restarts_total` | Counter | — | Worker process start/restart count. |
| `agentflow_worker_queue_depth` | Gauge | `queue` (`submitted` \| `prepared` \| `stale_tasks`) | Pending work items per worker queue. |

## Prometheus Scrape Configuration

```yaml
scrape_configs:
  - job_name: agentflow-api
    scrape_interval: 15s
    metrics_path: /metrics
    static_configs:
      - targets: ["api.agentflow.internal:8787"]
```

## Structured Tracing

`withSpan` and `createTraceContext` attach `traceId`, `spanId`, `span`, and `durationMs` to structured JSON logs across:
- `task.create`, `task.fund`, `task.assign`, `task.submit`, `task.confirm`, `task.reconcile`
- `worker.poll_submitted_ops`, `worker.expire_prepared_ops`, `worker.reconcile_tasks`

The request that prepares a chain operation sets its traceId, which broadcast and confirmation
polls reuse. Periodic task reconciliation uses the task id. A confirmation span includes pending polls.
Use the final outcome counter to check settlement. Manual reconciliation uses its own
process-local registry and emits a summary in the CLI logs.

## Dashboard and triage

Scrape the API for embedded workers. With RUN_WORKER=0, also scrape the worker at
HOST on WORKER_METRICS_PORT (default 8788). Restrict both paths to monitoring ingress.
Check the text response with `curl -fsS http://127.0.0.1:8787/metrics`.

| Panel | PromQL | Operator check |
| --- | --- | --- |
| Last cycle rate | `rate(agentflow_reconcile_cycles_total{mode="worker"}[5m])` | Check worker logs and database connectivity if flat. |
| Duration p95 | `histogram_quantile(0.95,sum by(le)(rate(agentflow_reconcile_duration_seconds_bucket[5m])))` | Compare RPC and SQL latency. |
| Queues | `max by(queue)(agentflow_worker_queue_depth)` | Submitted and stale depth include rows beyond batch limits. Prepared counts expired candidates. |
| Outcomes | `sum by(outcome)(rate(agentflow_tx_submissions_total[5m]))` | Separate RPC responses from terminal outcomes. One operation can contribute both. |
| Ledger distance | `max(agentflow_reconcile_lag_ledgers)` | Check cursor retention and inspect chain events before repair. |
| Starts | `agentflow_worker_restarts_total` | Counter resets on process exit. Compare with process supervisor restart history. |
