/**
 * Prometheus-format metrics registry and lightweight trace-span utilities (#229).
 *
 * Dependency-free implementation producing Prometheus 0.0.4 text exposition for
 * `/metrics` and propagating W3C-compatible `traceId` / `spanId` fields into
 * structured API, reconcile, and worker logs.
 */
import { randomBytes } from "node:crypto";

export type MetricLabels = Readonly<Record<string, string>>;

function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/"/g, '\\"');
}

function labelKey(labels: MetricLabels): string {
  const keys = Object.keys(labels).sort();
  if (keys.length === 0) return "";
  return keys.map((k) => `${k}="${escapeLabelValue(labels[k] ?? "")}"`).join(",");
}

function formatLabels(key: string, extra?: string): string {
  if (!key && !extra) return "";
  if (key && extra) return `{${key},${extra}}`;
  return `{${key || extra}}`;
}

export class Counter {
  readonly name: string;
  readonly help: string;
  private readonly values = new Map<string, number>();

  constructor(name: string, help: string) {
    this.name = name;
    this.help = help;
  }

  inc(labels: MetricLabels = {}, amount = 1): void {
    const key = labelKey(labels);
    this.values.set(key, (this.values.get(key) ?? 0) + amount);
  }

  get(labels: MetricLabels = {}): number {
    return this.values.get(labelKey(labels)) ?? 0;
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
    if (this.values.size === 0) {
      lines.push(`${this.name} 0`);
      return lines;
    }
    for (const [key, val] of [...this.values.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`${this.name}${formatLabels(key)} ${val}`);
    }
    return lines;
  }
}

export class Gauge {
  readonly name: string;
  readonly help: string;
  private readonly values = new Map<string, number>();

  constructor(name: string, help: string) {
    this.name = name;
    this.help = help;
  }

  set(value: number, labels: MetricLabels = {}): void {
    this.values.set(labelKey(labels), value);
  }

  get(labels: MetricLabels = {}): number {
    return this.values.get(labelKey(labels)) ?? 0;
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} gauge`];
    if (this.values.size === 0) {
      lines.push(`${this.name} 0`);
      return lines;
    }
    for (const [key, val] of [...this.values.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      lines.push(`${this.name}${formatLabels(key)} ${val}`);
    }
    return lines;
  }
}

interface HistogramSeries {
  counts: number[];
  sum: number;
  count: number;
}

export class Histogram {
  readonly name: string;
  readonly help: string;
  readonly buckets: readonly number[];
  private readonly series = new Map<string, HistogramSeries>();

  constructor(name: string, help: string, buckets: readonly number[]) {
    this.name = name;
    this.help = help;
    this.buckets = [...buckets].sort((a, b) => a - b);
  }

  observe(value: number, labels: MetricLabels = {}): void {
    const key = labelKey(labels);
    let entry = this.series.get(key);
    if (!entry) {
      entry = { counts: new Array<number>(this.buckets.length).fill(0), sum: 0, count: 0 };
      this.series.set(key, entry);
    }
    for (let i = 0; i < this.buckets.length; i += 1) {
      if (value <= (this.buckets[i] as number)) {
        entry.counts[i] = (entry.counts[i] ?? 0) + 1;
      }
    }
    entry.sum += value;
    entry.count += 1;
  }

  getCount(labels: MetricLabels = {}): number {
    return this.series.get(labelKey(labels))?.count ?? 0;
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    for (const [key, entry] of [...this.series.entries()].sort(([a], [b]) => a.localeCompare(b))) {
      for (let i = 0; i < this.buckets.length; i += 1) {
        const le = String(this.buckets[i]);
        lines.push(`${this.name}_bucket${formatLabels(key, `le="${le}"`)} ${entry.counts[i] ?? 0}`);
      }
      lines.push(`${this.name}_bucket${formatLabels(key, 'le="+Inf"')} ${entry.count}`);
      lines.push(`${this.name}_sum${formatLabels(key)} ${entry.sum}`);
      lines.push(`${this.name}_count${formatLabels(key)} ${entry.count}`);
    }
    return lines;
  }
}

export class MetricsRegistry {
  private readonly items: Array<Counter | Gauge | Histogram> = [];

  counter(name: string, help: string): Counter {
    const c = new Counter(name, help);
    this.items.push(c);
    return c;
  }

  gauge(name: string, help: string): Gauge {
    const g = new Gauge(name, help);
    this.items.push(g);
    return g;
  }

  histogram(name: string, help: string, buckets: readonly number[]): Histogram {
    const h = new Histogram(name, help, buckets);
    this.items.push(h);
    return h;
  }

  /** Renders all registered metrics in Prometheus text exposition format 0.0.4. */
  renderPrometheus(): string {
    return `${this.items.flatMap((m) => m.render()).join("\n")}\n`;
  }
}

export const PROMETHEUS_CONTENT_TYPE = "text/plain; version=0.0.4; charset=utf-8";

const DURATION_BUCKETS = [0.005, 0.01, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10] as const;

export interface AgentFlowMetrics {
  readonly registry: MetricsRegistry;
  readonly workerCycles: Counter;
  readonly workerRestarts: Counter;
  readonly workerQueueDepth: Gauge;
  readonly reconcileLagSeconds: Gauge;
  readonly reconcileDurationSeconds: Histogram;
  readonly reconcileDifferences: Counter;
  readonly txSubmissions: Counter;
  readonly taskLifecycleSpans: Counter;
  readonly httpRequests: Counter;
  render(): string;
}

export function createAgentFlowMetrics(registry = new MetricsRegistry()): AgentFlowMetrics {
  const workerCycles = registry.counter(
    "agentflow_worker_cycles_total",
    "Total reconcile worker phase executions by phase and outcome",
  );
  const workerRestarts = registry.counter(
    "agentflow_worker_restarts_total",
    "Total reconcile worker starts and error-recovery restarts",
  );
  const workerQueueDepth = registry.gauge(
    "agentflow_worker_queue_depth",
    "Current reconcile worker queue depth by queue name",
  );
  const reconcileLagSeconds = registry.gauge(
    "agentflow_reconcile_lag_seconds",
    "Observed reconciliation lag in seconds between chain state and database",
  );
  const reconcileDurationSeconds = registry.histogram(
    "agentflow_reconcile_duration_seconds",
    "Duration in seconds of reconcile worker phases and replay scans",
    DURATION_BUCKETS,
  );
  const reconcileDifferences = registry.counter(
    "agentflow_reconcile_differences_total",
    "Total state differences detected during reconciliation by field",
  );
  const txSubmissions = registry.counter(
    "agentflow_tx_submissions_total",
    "Total Stellar/Soroban transaction submission and confirmation outcomes",
  );
  const taskLifecycleSpans = registry.counter(
    "agentflow_task_lifecycle_spans_total",
    "Completed tracing spans across task lifecycle stages",
  );
  const httpRequests = registry.counter(
    "agentflow_http_requests_total",
    "HTTP requests served by the API by method, route, and status class",
  );

  return {
    registry,
    workerCycles,
    workerRestarts,
    workerQueueDepth,
    reconcileLagSeconds,
    reconcileDurationSeconds,
    reconcileDifferences,
    txSubmissions,
    taskLifecycleSpans,
    httpRequests,
    render: () => registry.renderPrometheus(),
  };
}

/** Default process-wide metrics instance shared between API and in-process worker. */
export const defaultMetrics = createAgentFlowMetrics();

// ----- Tracing helpers -------------------------------------------------------

export type TaskLifecycleStage = "create" | "fund" | "assign" | "submit" | "confirm" | "reconcile";

export interface TraceContext {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  stage?: string;
}

export interface MinimalLog {
  info(obj: Record<string, unknown>, msg?: string): void;
  warn(obj: Record<string, unknown>, msg?: string): void;
  error(obj: Record<string, unknown>, msg?: string): void;
}

const TRACE_ID_RE = /^[0-9a-f]{16,64}$/i;

export function createTraceId(): string {
  return randomBytes(16).toString("hex");
}

export function createSpanId(): string {
  return randomBytes(8).toString("hex");
}

export function normalizeTraceId(raw: string | undefined): string {
  if (raw && TRACE_ID_RE.test(raw.trim())) return raw.trim().toLowerCase();
  return createTraceId();
}

/** Wraps a structured logger so every log line includes `traceId` and `spanId`. */
export function withTraceLog<L extends MinimalLog>(log: L, trace: TraceContext): MinimalLog {
  const base: Record<string, unknown> = {
    traceId: trace.traceId,
    spanId: trace.spanId,
    ...(trace.parentSpanId ? { parentSpanId: trace.parentSpanId } : {}),
    ...(trace.stage ? { stage: trace.stage } : {}),
  };
  return {
    info: (obj, msg) => log.info({ ...base, ...obj }, msg),
    warn: (obj, msg) => log.warn({ ...base, ...obj }, msg),
    error: (obj, msg) => log.error({ ...base, ...obj }, msg),
  };
}

/** Runs an async unit of work inside a named lifecycle span, recording metrics and duration. */
export async function runWithSpan<T>(
  options: {
    stage: TaskLifecycleStage;
    traceId?: string;
    parentSpanId?: string;
    metrics?: AgentFlowMetrics;
    log?: MinimalLog;
    attrs?: Record<string, unknown>;
  },
  fn: (ctx: TraceContext, tracedLog: MinimalLog | undefined) => Promise<T>,
): Promise<T> {
  const ctx: TraceContext = {
    traceId: normalizeTraceId(options.traceId),
    spanId: createSpanId(),
    parentSpanId: options.parentSpanId,
    stage: options.stage,
  };
  const tracedLog = options.log ? withTraceLog(options.log, ctx) : undefined;
  const started = performance.now();
  try {
    const result = await fn(ctx, tracedLog);
    const durationSec = (performance.now() - started) / 1000;
    options.metrics?.taskLifecycleSpans.inc({ stage: options.stage, outcome: "ok" });
    options.metrics?.reconcileDurationSeconds.observe(durationSec, { phase: options.stage });
    tracedLog?.info(
      { ...options.attrs, durationMs: Math.round(durationSec * 1000) },
      `span.${options.stage}.ok`,
    );
    return result;
  } catch (error) {
    const durationSec = (performance.now() - started) / 1000;
    options.metrics?.taskLifecycleSpans.inc({ stage: options.stage, outcome: "error" });
    options.metrics?.reconcileDurationSeconds.observe(durationSec, { phase: options.stage });
    tracedLog?.error(
      { ...options.attrs, durationMs: Math.round(durationSec * 1000), err: String(error) },
      `span.${options.stage}.error`,
    );
    throw error;
  }
}
