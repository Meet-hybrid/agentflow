import { randomUUID } from "node:crypto";

export interface TraceContext {
  traceId: string;
  spanId: string;
  span: string;
}

export function createTraceContext(span: string, parentTraceId?: string): TraceContext {
  return {
    traceId: parentTraceId ?? randomUUID(),
    spanId: randomUUID().slice(0, 16),
    span,
  };
}

export async function withSpan<T>(
  log: { info(obj: unknown, msg?: string): void; error?(obj: unknown, msg?: string): void },
  span: string,
  fn: (ctx: TraceContext) => Promise<T>,
  parentTraceId?: string,
): Promise<T> {
  const ctx = createTraceContext(span, parentTraceId);
  const startedAt = Date.now();
  log.info({ traceId: ctx.traceId, spanId: ctx.spanId, span }, `span:start:${span}`);
  try {
    const result = await fn(ctx);
    log.info(
      {
        traceId: ctx.traceId,
        spanId: ctx.spanId,
        span,
        durationMs: Date.now() - startedAt,
      },
      `span:end:${span}`,
    );
    return result;
  } catch (err) {
    log.error?.(
      {
        traceId: ctx.traceId,
        spanId: ctx.spanId,
        span,
        durationMs: Date.now() - startedAt,
        err: String(err),
      },
      `span:error:${span}`,
    );
    throw err;
  }
}

type Labels = Record<string, string>;

function labelKey(labels?: Labels): string {
  if (!labels) return "";
  const entries = Object.entries(labels).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return "";
  return `{${entries.map(([k, v]) => `${k}="${v.replace(/"/g, '\\"')}"`).join(",")}}`;
}

export class Counter {
  public readonly name: string;
  public readonly help: string;
  private readonly values = new Map<string, number>();

  constructor(name: string, help: string) {
    this.name = name;
    this.help = help;
  }

  inc(labels?: Labels, delta = 1): void {
    const key = labelKey(labels);
    this.values.set(key, (this.values.get(key) ?? 0) + delta);
  }

  get(labels?: Labels): number {
    return this.values.get(labelKey(labels)) ?? 0;
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} counter`];
    if (this.values.size === 0) {
      lines.push(`${this.name} 0`);
    } else {
      for (const [k, v] of this.values.entries()) {
        lines.push(`${this.name}${k} ${v}`);
      }
    }
    return lines;
  }
}

export class Gauge {
  public readonly name: string;
  public readonly help: string;
  private readonly values = new Map<string, number>();

  constructor(name: string, help: string) {
    this.name = name;
    this.help = help;
  }

  set(value: number, labels?: Labels): void {
    this.values.set(labelKey(labels), value);
  }

  get(labels?: Labels): number {
    return this.values.get(labelKey(labels)) ?? 0;
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} gauge`];
    if (this.values.size === 0) {
      lines.push(`${this.name} 0`);
    } else {
      for (const [k, v] of this.values.entries()) {
        lines.push(`${this.name}${k} ${v}`);
      }
    }
    return lines;
  }
}

export class Histogram {
  public readonly name: string;
  public readonly help: string;
  public readonly buckets: number[];
  private readonly counts = new Map<string, number[]>();
  private readonly sums = new Map<string, number>();
  private readonly totals = new Map<string, number>();

  constructor(name: string, help: string, buckets: number[] = [0.01, 0.05, 0.1, 0.5, 1, 5, 15]) {
    this.name = name;
    this.help = help;
    this.buckets = buckets;
  }

  observe(value: number, labels?: Labels): void {
    const key = labelKey(labels);
    const arr = this.counts.get(key) ?? new Array<number>(this.buckets.length).fill(0);
    for (let i = 0; i < this.buckets.length; i++) {
      const bound = this.buckets[i];
      if (bound !== undefined && value <= bound) {
        arr[i] = (arr[i] ?? 0) + 1;
      }
    }
    this.counts.set(key, arr);
    this.sums.set(key, (this.sums.get(key) ?? 0) + value);
    this.totals.set(key, (this.totals.get(key) ?? 0) + 1);
  }

  render(): string[] {
    const lines = [`# HELP ${this.name} ${this.help}`, `# TYPE ${this.name} histogram`];
    for (const [k, arr] of this.counts.entries()) {
      const inner = k ? `${k.slice(1, -1)},` : "";
      for (let i = 0; i < this.buckets.length; i++) {
        lines.push(`${this.name}_bucket{${inner}le="${this.buckets[i]}"} ${arr[i]}`);
      }
      const total = this.totals.get(k) ?? 0;
      lines.push(`${this.name}_bucket{${inner}le="+Inf"} ${total}`);
      lines.push(`${this.name}_sum${k} ${this.sums.get(k) ?? 0}`);
      lines.push(`${this.name}_count${k} ${total}`);
    }
    return lines;
  }
}

export class MetricsRegistry {
  public readonly reconcileCycles = new Counter(
    "agentflow_reconcile_cycles_total",
    "Total number of reconciliation cycles executed",
  );
  public readonly reconcileDifferences = new Counter(
    "agentflow_reconcile_differences_total",
    "Total number of DB vs chain differences detected during reconciliation",
  );
  public readonly reconcileLagLedgers = new Gauge(
    "agentflow_reconcile_lag_ledgers",
    "Ledger lag between chain tip and reconciliation start ledger",
  );
  public readonly reconcileDuration = new Histogram(
    "agentflow_reconcile_duration_seconds",
    "Duration of reconciliation cycles in seconds",
  );
  public readonly txSubmissions = new Counter(
    "agentflow_tx_submissions_total",
    "Total Stellar transaction submission outcomes",
  );
  public readonly workerRestarts = new Counter(
    "agentflow_worker_restarts_total",
    "Total number of reconcile worker starts/restarts",
  );
  public readonly workerQueueDepth = new Gauge(
    "agentflow_worker_queue_depth",
    "Current queue depth observed by the reconcile worker",
  );

  renderPrometheus(): string {
    return [
      ...this.reconcileCycles.render(),
      ...this.reconcileDifferences.render(),
      ...this.reconcileLagLedgers.render(),
      ...this.reconcileDuration.render(),
      ...this.txSubmissions.render(),
      ...this.workerRestarts.render(),
      ...this.workerQueueDepth.render(),
      "",
    ].join("\n");
  }
}

export const metrics = new MetricsRegistry();
