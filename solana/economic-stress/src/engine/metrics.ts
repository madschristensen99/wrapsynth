export function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos), hi = Math.ceil(pos);
  if (lo === hi) return sorted[lo];
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export function mean(xs: number[]): number {
  return xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : NaN;
}

export function normalConfidenceInterval(xs: number[], z = 1.96): { mean: number; low: number; high: number; n: number } {
  const n = xs.length;
  const m = mean(xs);
  if (!n) return { mean: NaN, low: NaN, high: NaN, n: 0 };
  const variance = xs.reduce((a, x) => a + (x - m) ** 2, 0) / Math.max(1, n - 1);
  const half = z * Math.sqrt(variance / n);
  return { mean: m, low: m - half, high: m + half, n };
}

export function summarizeNumeric(xs: number[]): Record<string, number> {
  const s = [...xs].filter(Number.isFinite).sort((a, b) => a - b);
  return {
    count: xs.length,
    valid: s.length,
    mean: mean(s),
    median: quantile(s, 0.5),
    p90Adverse: quantile(s, 0.9),
    p95Adverse: quantile(s, 0.95),
    p99Adverse: quantile(s, 0.99),
    worst: s.length ? s[s.length - 1] : NaN,
  };
}

export function csvEscape(x: unknown): string {
  const s = x == null ? '' : String(x);
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function toCsv<T extends Record<string, unknown>>(rows: T[], columns?: string[]): string {
  const cols = columns ?? [...new Set(rows.flatMap(r => Object.keys(r)))];
  return [cols.join(','), ...rows.map(r => cols.map(c => csvEscape(r[c])).join(','))].join('\n') + '\n';
}
