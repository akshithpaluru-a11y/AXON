// Deterministic performance statistics. Crypto trades 24/7: annualization uses 365 days.

export const mean = (a: number[]) => (a.length ? a.reduce((s, x) => s + x, 0) / a.length : NaN);

export function stdev(a: number[], sample = true): number {
  if (a.length < (sample ? 2 : 1)) return NaN;
  const m = mean(a);
  return Math.sqrt(a.reduce((s, x) => s + (x - m) ** 2, 0) / (a.length - (sample ? 1 : 0)));
}

export function simpleReturns(series: number[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < series.length; i++) if (series[i - 1] !== 0) out.push(series[i] / series[i - 1] - 1);
  return out;
}

export function logReturns(series: number[]): number[] {
  const out: number[] = [];
  for (let i = 1; i < series.length; i++) if (series[i - 1] > 0 && series[i] > 0) out.push(Math.log(series[i] / series[i - 1]));
  return out;
}

/** Annualized Sharpe (risk-free = 0). periodsPerYear e.g. 365 for daily returns. */
export function sharpe(returns: number[], periodsPerYear: number): number {
  const sd = stdev(returns);
  return sd > 0 ? (mean(returns) / sd) * Math.sqrt(periodsPerYear) : NaN;
}

/** Annualized Sortino with target 0 and downside deviation over all periods. */
export function sortino(returns: number[], periodsPerYear: number): number {
  if (returns.length < 2) return NaN;
  const dd = Math.sqrt(returns.reduce((s, r) => s + Math.min(r, 0) ** 2, 0) / returns.length);
  return dd > 0 ? (mean(returns) / dd) * Math.sqrt(periodsPerYear) : NaN;
}

export function maxDrawdown(equity: number[]) {
  let peak = -Infinity, peakIdx = 0, mdd = 0, from = 0, to = 0;
  for (let i = 0; i < equity.length; i++) {
    if (equity[i] > peak) { peak = equity[i]; peakIdx = i; }
    const dd = peak > 0 ? (peak - equity[i]) / peak : 0;
    if (dd > mdd) { mdd = dd; from = peakIdx; to = i; }
  }
  return { mdd, from, to };
}

export interface TradeStats {
  trades: number; wins: number; losses: number;
  winRate: number; profitFactor: number; expectancy: number;
  avgWin: number; avgLoss: number; grossProfit: number; grossLoss: number; net: number;
}

export function tradeStats(pnls: number[]): TradeStats {
  const wins = pnls.filter((p) => p > 0), losses = pnls.filter((p) => p < 0);
  const gp = wins.reduce((s, x) => s + x, 0), gl = -losses.reduce((s, x) => s + x, 0);
  return {
    trades: pnls.length,
    wins: wins.length,
    losses: losses.length,
    winRate: pnls.length ? wins.length / pnls.length : NaN,
    profitFactor: gl > 0 ? gp / gl : gp > 0 ? Infinity : NaN,
    expectancy: pnls.length ? (gp - gl) / pnls.length : NaN,
    avgWin: wins.length ? gp / wins.length : NaN,
    avgLoss: losses.length ? -gl / losses.length : NaN,
    grossProfit: gp,
    grossLoss: gl,
    net: gp - gl,
  };
}

/** Realized volatility, annualized, from log returns sampled every `periodMs`. */
export function realizedVol(prices: number[], periodMs: number): number {
  const r = logReturns(prices);
  const sd = stdev(r);
  return sd * Math.sqrt((365 * 86_400_000) / periodMs);
}

export function correlation(a: number[], b: number[]): number {
  const n = Math.min(a.length, b.length);
  if (n < 3) return NaN;
  const x = a.slice(-n), y = b.slice(-n);
  const mx = mean(x), my = mean(y);
  let sxy = 0, sxx = 0, syy = 0;
  for (let i = 0; i < n; i++) { sxy += (x[i] - mx) * (y[i] - my); sxx += (x[i] - mx) ** 2; syy += (y[i] - my) ** 2; }
  return sxx > 0 && syy > 0 ? sxy / Math.sqrt(sxx * syy) : NaN;
}

export function quantile(sorted: number[], q: number): number {
  if (!sorted.length) return NaN;
  const pos = (sorted.length - 1) * q, lo = Math.floor(pos), hi = Math.ceil(pos);
  return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

/** Deterministic PRNG (mulberry32) so research runs are reproducible from a seed. */
export function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Bootstrap the final compounded return of a trade-return sequence. */
export function bootstrapFinalReturn(tradeReturns: number[], iterations = 1000, seed = 42) {
  if (tradeReturns.length < 5) return null;
  const r = rng(seed);
  const finals: number[] = [];
  for (let k = 0; k < iterations; k++) {
    let eq = 1;
    for (let i = 0; i < tradeReturns.length; i++) eq *= 1 + tradeReturns[Math.floor(r() * tradeReturns.length)];
    finals.push(eq - 1);
  }
  finals.sort((a, b) => a - b);
  return { p05: quantile(finals, 0.05), p50: quantile(finals, 0.5), p95: quantile(finals, 0.95), probLoss: finals.filter((x) => x < 0).length / finals.length };
}
