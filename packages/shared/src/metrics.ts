/**
 * A tiny in-process metrics registry that renders the Prometheus text format.
 *
 * Why hand-rolled instead of prom-client: the point of this repo is to see the moving
 * parts. A counter is a number, a gauge is a number that goes down too, and a latency
 * "histogram" here is a bounded window of recent samples from which we read p50/p95.
 * In production you would swap this for prom-client or OTel metrics — same shape.
 */
type Labels = Record<string, string | number>;

const key = (name: string, labels: Labels = {}) => {
  const parts = Object.entries(labels)
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([k, v]) => `${k}="${String(v).replace(/"/g, '\\"')}"`);
  return parts.length ? `${name}{${parts.join(",")}}` : name;
};

export function quantile(sorted: number[], q: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1));
  return sorted[idx]!;
}

export class MetricsRegistry {
  private counters = new Map<string, number>();
  private gauges = new Map<string, number>();
  private samples = new Map<string, { name: string; labels: Labels; values: number[] }>();
  constructor(private readonly window = 1000) {}

  inc(name: string, labels?: Labels, by = 1) {
    const k = key(name, labels);
    this.counters.set(k, (this.counters.get(k) ?? 0) + by);
  }
  set(name: string, value: number, labels?: Labels) {
    this.gauges.set(key(name, labels), value);
  }
  observe(name: string, value: number, labels: Labels = {}) {
    const k = key(name, labels);
    let s = this.samples.get(k);
    if (!s) {
      s = { name, labels, values: [] };
      this.samples.set(k, s);
    }
    s.values.push(value);
    if (s.values.length > this.window) s.values.shift();
  }
  /** Time an async function into a latency series (milliseconds). */
  async time<T>(name: string, labels: Labels, fn: () => Promise<T>): Promise<T> {
    const start = performance.now();
    try {
      return await fn();
    } finally {
      this.observe(name, performance.now() - start, labels);
    }
  }
  summary(name: string, labels: Labels = {}) {
    const s = this.samples.get(key(name, labels));
    const sorted = [...(s?.values ?? [])].sort((a, b) => a - b);
    return { count: sorted.length, p50: quantile(sorted, 0.5), p95: quantile(sorted, 0.95) };
  }
  counter(name: string, labels?: Labels) {
    return this.counters.get(key(name, labels)) ?? 0;
  }
  toPrometheus(): string {
    const lines: string[] = [];
    for (const [k, v] of this.counters) lines.push(`${k} ${v}`);
    for (const [k, v] of this.gauges) lines.push(`${k} ${v}`);
    for (const s of this.samples.values()) {
      const sorted = [...s.values].sort((a, b) => a - b);
      for (const q of [0.5, 0.95])
        lines.push(`${key(s.name, { ...s.labels, quantile: q })} ${quantile(sorted, q).toFixed(2)}`);
      lines.push(`${key(`${s.name}_count`, s.labels)} ${sorted.length}`);
    }
    return lines.join("\n") + "\n";
  }
  snapshot() {
    return {
      counters: Object.fromEntries(this.counters),
      gauges: Object.fromEntries(this.gauges),
      latencies: Object.fromEntries(
        [...this.samples.entries()].map(([k, s]) => {
          const sorted = [...s.values].sort((a, b) => a - b);
          return [k, { count: sorted.length, p50: quantile(sorted, 0.5), p95: quantile(sorted, 0.95) }];
        }),
      ),
    };
  }
}

/** Process-wide registry. */
export const metrics = new MetricsRegistry();
