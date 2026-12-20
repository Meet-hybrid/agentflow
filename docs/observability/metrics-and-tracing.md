# Metrics and Tracing Runbook

AgentFlow exposes Prometheus-formatted operational metrics on `GET /metrics` (`Content-Type: text/plain; version=0.0.4; charset=utf-8`) and propagates `traceId` / `spanId` correlation identifiers across API requests, task lifecycle operations, and reconcile worker iterations.

## Defined Metrics

| Metric | Type | Labels | Description |
|---|---|---|---|
| `agentflow_worker_cycles_total` | Counter | `phase`, `outcome` | Worker phase executions (`poll_ops`, `expire_ops`, `index_events`, `reconcile_tasks`, `iteration`) |
| `agentflow_worker_restarts_total` | Counter | — | Worker starts and error-recovery restarts |
| `agentflow_worker_queue_depth` | Gauge | `queue` | Current queue depth (`submitted_ops`, `prepared_expired_ops`, `stale_tasks`) |
| `agentflow_reconcile_lag_seconds` | Gauge | — | Estimated lag in seconds between chain tip and reconciled state |
| `agentflow_reconcile_duration_seconds` | Histogram | `phase` | Duration histogram (buckets `5ms..10s`) across reconcile and lifecycle phases |
| `agentflow_reconcile_differences_total` | Counter | `field` | State mismatches detected during event replay (`status`, `amount`, `rejections`, `missing`) |
| `agentflow_tx_submissions_total` | Counter | `action`, `outcome` | Stellar/Soroban tx outcomes (`submitted`, `confirmed`, `failed`, `expired`) |
| `agentflow_task_lifecycle_spans_total` | Counter | `stage`, `outcome` | Tracing spans completed across `create`, `fund`, `assign`, `submit`, `confirm`, `reconcile` |
| `agentflow_http_requests_total` | Counter | `method`, `route`, `status_class` | API HTTP request counts |

## Scraping with Prometheus

```yaml
scrape_configs:
  - job_name: agentflow-api
    scrape_interval: 15s
    metrics_path: /metrics
    static_configs:
      - targets: ["127.0.0.1:8787"]
```

Manual scrape check:

```bash
curl -fsS http://127.0.0.1:8787/metrics | head -n 40
```

## Starter Dashboard PromQL Queries

- **Reconcile error rate:** `sum(rate(agentflow_worker_cycles_total{outcome="error"}[5m])) by (phase)`
- **P95 reconcile duration:** `histogram_quantile(0.95, sum(rate(agentflow_reconcile_duration_seconds_bucket[5m])) by (le, phase))`
- **Submitted tx backlog:** `agentflow_worker_queue_depth{queue="submitted_ops"}`
- **Reconciliation lag:** `agentflow_reconcile_lag_seconds`
- **Tx failure ratio:** `sum(rate(agentflow_tx_submissions_total{outcome="failed"}[15m])) / clamp_min(sum(rate(agentflow_tx_submissions_total[15m])), 1)`

## Distributed Tracing & Structured Logs

- Every HTTP request accepts an incoming `x-trace-id` header (16–64 hex characters) or generates a new 32-hex `traceId`, echoes `x-trace-id` on the response, and binds `traceId` to Fastify request logs.
- Every reconcile worker iteration and `reconcile()` run generates a fresh `traceId` + per-phase `spanId`, attaching both to every structured log line (`poll_ops`, `index_events`, `reconcile_tasks`).
