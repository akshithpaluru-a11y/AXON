// Deterministic, versioned strategy functions. A strategy sees ONLY closed bars up to the decision bar and
// returns a hypothesis with explicit entry reference, stop (invalidation), target and time stop.
// Long and short: a short signal has its stop ABOVE the reference price and its target BELOW it. Shorts are paper
// only (sell first, buy back later, with a modelled borrow fee); the Alpaca mirror skips them.
import type { Candle } from '../../shared/types';
import { ema, rsi, atr, sma, stdAt } from '../../shared/indicators';
import { tfMs, type Timeframe } from '../../shared/timeframes';
import { ROUND_TRIP_COST, STOP_COST_MULT } from './exec-config';

export type Direction = 'long' | 'short';

export interface StrategySignal {
  direction: Direction;
  ref: number;            // decision reference price (close of decision bar)
  stop: number;
  target: number;
  maxBars: number;        // time stop in bars of the strategy timeframe
  rationale: string;
  evidence: { fact: string; value?: number }[];
  barTime: number;        // decision bar open time
}

export interface StrategyDef {
  id: string;
  version: string;
  name: string;
  tf: Timeframe;
  description: string;
  regimes: string[];      // compatible trend regimes
  direction: Direction;   // which way this strategy trades
  defaults: Record<string, number>;
  grid: Record<string, number[]>; // research parameter grid
  minBars: number;
  /** Registry stage when first seeded: 'paper' trades on paper; 'research' is evaluated by A08 only until promoted. */
  seedStage?: 'paper' | 'research';
  /** Must be a pure function of (bars, p): the research engine caches signals per (bar, params) across folds and runs.
   *  ctx: optional shared indicators for this exact window (see IndCtx); omitted, a fresh one is built. */
  evaluate(bars: Candle[], p: Record<string, number>, ctx?: IndCtx): StrategySignal | null;
}

/**
 * Indicators over ONE evaluation window, computed on first use and memoized. Live evaluation builds a fresh one per
 * call. The research engine shares one per bar across every parameter set it tries, so work that does not depend on
 * the parameter being varied (closes, RSI14, ATR14, volume SMA, Bollinger mid/sd, swing and N-bar extremes) is done
 * once per bar instead of once per parameter set. Every value is the same indicator call on the same window as before,
 * so results are bit-identical. Never share one across different windows.
 */
export class IndCtx {
  private memo: Map<number, unknown>[] = []; // one map per indicator kind, keyed by period (no string keys per lookup)
  private cs?: number[];
  private vs?: number[];
  constructor(readonly b: Candle[]) {}
  private m<T>(kind: number, n: number, f: () => T): T {
    const byN = (this.memo[kind] ??= new Map());
    let v = byN.get(n) as T | undefined;
    if (v === undefined) { v = f(); byN.set(n, v); }
    return v;
  }
  get c(): number[] { return (this.cs ??= this.b.map((x) => x.c)); }
  get v(): number[] { return (this.vs ??= this.b.map((x) => x.v)); }
  ema(n: number): number[] { return this.m(1, n, () => ema(this.c, n)); }
  rsi(n: number): number[] { return this.m(2, n, () => rsi(this.c, n)); }
  atr(n: number): number[] { return this.m(3, n, () => atr(this.b.map((x) => x.h), this.b.map((x) => x.l), this.c, n)); }
  volSma(n: number): number[] { return this.m(4, n, () => sma(this.v, n)); }
  /** Bollinger middle band (the same running-sum SMA bollinger() uses) and the population sd at the LAST bar only:
   *  band(k) = mid[last] ± k·sdLast, exactly as bollinger(c, n, k) computes it at that index. */
  bbMid(n: number): number[] { return this.m(5, n, () => sma(this.c, n)); }
  bbSdLast(n: number): number { return this.m(6, n, () => stdAt(this.c, n, this.b.length - 1)); }
  /** Highest high / lowest low of the `n` bars before the last one. */
  priorHigh(n: number): number { const i = this.b.length - 1; return this.m(7, n, () => Math.max(...this.b.slice(i - n, i).map((y) => y.h))); }
  priorLow(n: number): number { const i = this.b.length - 1; return this.m(8, n, () => Math.min(...this.b.slice(i - n, i).map((y) => y.l))); }
  /** Lowest low / highest high of the last 5 bars (swing stop). */
  get swingLow(): number { return this.m(9, 5, () => Math.min(...this.b.slice(-5).map((y) => y.l))); }
  get swingHigh(): number { return this.m(10, 5, () => Math.max(...this.b.slice(-5).map((y) => y.h))); }
}

const L = <T>(a: T[], k = 1) => a[a.length - k];

export const STRATEGIES: StrategyDef[] = [
  {
    id: 'trend_pullback', version: '1.0.0', name: 'Trend pullback', tf: '5m',
    description: 'In an uptrend (EMA fast > EMA slow, slow rising) buy a bar that tags the fast EMA and closes back above it with RSI in a neutral band.',
    regimes: ['trending_up'], direction: 'long',
    defaults: { fast: 20, slow: 50, rsiLo: 40, rsiHi: 62, atrMult: 1.5, rr: 2, maxBars: 24 },
    grid: { fast: [14, 20], slow: [50, 80], atrMult: [1.2, 1.5, 2], rr: [1.5, 2, 3] },
    minBars: 120,
    evaluate(b, p, ctx) {
      if (b.length < Math.max(p.slow + 10, 60)) return null;
      const k = ctx ?? new IndCtx(b);
      const ef = k.ema(p.fast), es = k.ema(p.slow);
      const i = b.length - 1, x = b[i];
      if (!(ef[i] > es[i] && es[i] > es[i - 6])) return null;
      if (!(x.l <= ef[i] * 1.001 && x.c > ef[i] && x.c > x.o)) return null;
      const r = k.rsi(14), a = k.atr(14);
      if (!(r[i] >= p.rsiLo && r[i] <= p.rsiHi)) return null;
      const swing = k.swingLow;
      const stop = Math.min(swing, x.c - p.atrMult * a[i]);
      if (!(stop < x.c)) return null;
      return {
        direction: 'long', ref: x.c, stop, target: x.c + p.rr * (x.c - stop), maxBars: p.maxBars, barTime: x.t,
        rationale: `Uptrend pullback: EMA${p.fast} ${ef[i].toFixed(4)} > EMA${p.slow} ${es[i].toFixed(4)}; bar tagged EMA${p.fast} and closed above; RSI ${r[i].toFixed(1)}.`,
        evidence: [{ fact: `EMA${p.fast}`, value: ef[i] }, { fact: `EMA${p.slow}`, value: es[i] }, { fact: 'RSI14', value: r[i] }, { fact: 'ATR14', value: a[i] }],
      };
    },
  },
  {
    id: 'breakout_volume', version: '1.0.0', name: 'Volume-confirmed breakout', tf: '5m',
    description: 'Close above the prior N-bar high on volume > k x its average, closing in the top 30% of the bar range.',
    regimes: ['trending_up', 'range'], direction: 'long',
    defaults: { lookback: 20, volMult: 2, atrMult: 1.5, rr: 2, maxBars: 18 },
    grid: { lookback: [20, 36], volMult: [1.5, 2, 3], atrMult: [1.2, 1.5, 2], rr: [1.5, 2, 3] },
    minBars: 60,
    evaluate(b, p, ctx) {
      if (b.length < p.lookback + 20) return null;
      const k = ctx ?? new IndCtx(b);
      const v = k.v, vs = k.volSma(20);
      const i = b.length - 1, x = b[i];
      const priorHigh = k.priorHigh(p.lookback);
      const range = x.h - x.l;
      if (!(x.c > priorHigh && v[i] > p.volMult * vs[i - 1] && range > 0 && (x.c - x.l) / range >= 0.7)) return null;
      const a = k.atr(14);
      const stop = x.c - p.atrMult * a[i];
      return {
        direction: 'long', ref: x.c, stop, target: x.c + p.rr * (x.c - stop), maxBars: p.maxBars, barTime: x.t,
        rationale: `Close ${x.c} above ${p.lookback}-bar high ${priorHigh} on ${(v[i] / vs[i - 1]).toFixed(1)}x average volume.`,
        evidence: [{ fact: 'prior high', value: priorHigh }, { fact: 'volume ratio', value: v[i] / vs[i - 1] }, { fact: 'ATR14', value: a[i] }],
      };
    },
  },
  {
    id: 'mean_reversion_bb', version: '1.0.0', name: 'Range mean reversion', tf: '5m',
    description: 'In a range regime, buy a close below the lower Bollinger band with deeply oversold RSI; target the middle band.',
    regimes: ['range'], direction: 'long',
    defaults: { n: 20, k: 2.5, rsiMax: 25, atrMult: 1.2, maxBars: 12 },
    grid: { k: [2, 2.5, 3], rsiMax: [20, 25, 30], atrMult: [1, 1.2, 1.5] },
    minBars: 60,
    evaluate(b, p, ctx) {
      if (b.length < 40) return null;
      const k = ctx ?? new IndCtx(b);
      const mid = k.bbMid(p.n);
      const i = b.length - 1, x = b[i];
      const lower = mid[i] - p.k * k.bbSdLast(p.n); // = bollinger(c, n, k).lower[i]
      if (!(x.c < lower)) return null;
      const r = k.rsi(14);
      if (!(r[i] < p.rsiMax)) return null;
      const a = k.atr(14);
      const stop = x.c - p.atrMult * a[i];
      const target = mid[i];
      if (!(target > x.c && stop < x.c)) return null;
      return {
        direction: 'long', ref: x.c, stop, target, maxBars: p.maxBars, barTime: x.t,
        rationale: `Close ${x.c} below lower band ${lower.toFixed(4)} (k=${p.k}); RSI ${r[i].toFixed(1)}; target mid band.`,
        evidence: [{ fact: 'BB lower', value: lower }, { fact: 'BB mid', value: mid[i] }, { fact: 'RSI14', value: r[i] }],
      };
    },
  },
  // ---------- shorts: mirror images of the three long strategies ----------
  {
    id: 'trend_pullback_short', version: '1.0.0', name: 'Downtrend rally (short)', tf: '5m',
    description: 'In a downtrend (EMA fast < EMA slow, slow falling) short a bar that rallies into the fast EMA and closes back below it with RSI in a neutral band.',
    regimes: ['trending_down'], direction: 'short',
    defaults: { fast: 20, slow: 50, rsiLo: 38, rsiHi: 60, atrMult: 1.5, rr: 2, maxBars: 24 },
    grid: { fast: [14, 20], slow: [50, 80], atrMult: [1.2, 1.5, 2], rr: [1.5, 2, 3] },
    minBars: 120,
    evaluate(b, p, ctx) {
      if (b.length < Math.max(p.slow + 10, 60)) return null;
      const k = ctx ?? new IndCtx(b);
      const ef = k.ema(p.fast), es = k.ema(p.slow);
      const i = b.length - 1, x = b[i];
      if (!(ef[i] < es[i] && es[i] < es[i - 6])) return null;
      if (!(x.h >= ef[i] * 0.999 && x.c < ef[i] && x.c < x.o)) return null;
      const r = k.rsi(14), a = k.atr(14);
      if (!(r[i] >= p.rsiLo && r[i] <= p.rsiHi)) return null;
      const swing = k.swingHigh;
      const stop = Math.max(swing, x.c + p.atrMult * a[i]);
      if (!(stop > x.c)) return null;
      return {
        direction: 'short', ref: x.c, stop, target: x.c - p.rr * (stop - x.c), maxBars: p.maxBars, barTime: x.t,
        rationale: `Downtrend rally: EMA${p.fast} ${ef[i].toFixed(4)} < EMA${p.slow} ${es[i].toFixed(4)}; bar tagged EMA${p.fast} and closed below; RSI ${r[i].toFixed(1)}.`,
        evidence: [{ fact: `EMA${p.fast}`, value: ef[i] }, { fact: `EMA${p.slow}`, value: es[i] }, { fact: 'RSI14', value: r[i] }, { fact: 'ATR14', value: a[i] }],
      };
    },
  },
  {
    id: 'breakdown_volume', version: '1.0.0', name: 'Volume-confirmed breakdown (short)', tf: '5m',
    description: 'Short a close below the prior N-bar low on volume > k x its average, closing in the bottom 30% of the bar range.',
    regimes: ['trending_down', 'range'], direction: 'short',
    defaults: { lookback: 20, volMult: 2, atrMult: 1.5, rr: 2, maxBars: 18 },
    grid: { lookback: [20, 36], volMult: [1.5, 2, 3], atrMult: [1.2, 1.5, 2], rr: [1.5, 2, 3] },
    minBars: 60,
    evaluate(b, p, ctx) {
      if (b.length < p.lookback + 20) return null;
      const k = ctx ?? new IndCtx(b);
      const v = k.v, vs = k.volSma(20);
      const i = b.length - 1, x = b[i];
      const priorLow = k.priorLow(p.lookback);
      const range = x.h - x.l;
      if (!(x.c < priorLow && v[i] > p.volMult * vs[i - 1] && range > 0 && (x.h - x.c) / range >= 0.7)) return null;
      const a = k.atr(14);
      const stop = x.c + p.atrMult * a[i];
      return {
        direction: 'short', ref: x.c, stop, target: x.c - p.rr * (stop - x.c), maxBars: p.maxBars, barTime: x.t,
        rationale: `Close ${x.c} below ${p.lookback}-bar low ${priorLow} on ${(v[i] / vs[i - 1]).toFixed(1)}x average volume.`,
        evidence: [{ fact: 'prior low', value: priorLow }, { fact: 'volume ratio', value: v[i] / vs[i - 1] }, { fact: 'ATR14', value: a[i] }],
      };
    },
  },
  {
    id: 'mean_reversion_bb_short', version: '1.0.0', name: 'Range fade (short)', tf: '5m',
    description: 'In a range regime, short a close above the upper Bollinger band with deeply overbought RSI; target the middle band.',
    regimes: ['range'], direction: 'short',
    defaults: { n: 20, k: 2.5, rsiMin: 75, atrMult: 1.2, maxBars: 12 },
    grid: { k: [2, 2.5, 3], rsiMin: [70, 75, 80], atrMult: [1, 1.2, 1.5] },
    minBars: 60,
    evaluate(b, p, ctx) {
      if (b.length < 40) return null;
      const k = ctx ?? new IndCtx(b);
      const mid = k.bbMid(p.n);
      const i = b.length - 1, x = b[i];
      const upper = mid[i] + p.k * k.bbSdLast(p.n); // = bollinger(c, n, k).upper[i]
      if (!(x.c > upper)) return null;
      const r = k.rsi(14);
      if (!(r[i] > p.rsiMin)) return null;
      const a = k.atr(14);
      const stop = x.c + p.atrMult * a[i];
      const target = mid[i];
      if (!(target < x.c && stop > x.c)) return null;
      return {
        direction: 'short', ref: x.c, stop, target, maxBars: p.maxBars, barTime: x.t,
        rationale: `Close ${x.c} above upper band ${upper.toFixed(4)} (k=${p.k}); RSI ${r[i].toFixed(1)}; target mid band.`,
        evidence: [{ fact: 'BB upper', value: upper }, { fact: 'BB mid', value: mid[i] }, { fact: 'RSI14', value: r[i] }],
      };
    },
  },
  {
    id: 'failed_breakdown', version: '1.0.0', name: 'Failed breakdown (fade, long)', tf: '5m',
    description: 'The opposite bet to a volume breakdown: a bar closed below the prior N-bar low on heavy volume, and within a few bars price closes back above that broken low (the breakdown failed). Long from the reclaim, stop under the flush low, target a multiple of the risk. Starts in research: shadow-tested, trades only if promoted on evidence.',
    regimes: ['range', 'trending_up'], direction: 'long',
    defaults: { lookback: 20, volMult: 2, reclaimBars: 3, stopBuf: 0.25, rr: 2, maxBars: 18 },
    grid: { lookback: [20, 36], volMult: [1.5, 2, 3], reclaimBars: [1, 3], rr: [1.5, 2, 3] },
    minBars: 60, seedStage: 'research',
    evaluate(b, p, ctx) {
      if (b.length < p.lookback + p.reclaimBars + 22) return null;
      const i = b.length - 1, x = b[i];
      if (!(x.c > x.o)) return null;
      const k = ctx ?? new IndCtx(b);
      const v = k.v, vs = k.volSma(20);
      for (let j = i - 1; j >= i - p.reclaimBars; j--) {
        const r = b[j], range = r.h - r.l;
        let level = Infinity;
        for (let m = j - p.lookback; m < j; m++) level = Math.min(level, b[m].l);
        if (!(r.c < level && v[j] > p.volMult * vs[j - 1] && range > 0 && (r.h - r.c) / range >= 0.7)) continue;
        // the most recent breakdown decides: this bar must be the FIRST close back above the broken low
        if (!(x.c > level)) return null;
        for (let m = j + 1; m < i; m++) if (b[m].c > level) return null;
        let flush = Infinity;
        for (let m = j; m <= i; m++) flush = Math.min(flush, b[m].l);
        const a = k.atr(14);
        const stop = flush - p.stopBuf * a[i];
        if (!(stop < x.c)) return null;
        return {
          direction: 'long', ref: x.c, stop, target: x.c + p.rr * (x.c - stop), maxBars: p.maxBars, barTime: x.t,
          rationale: `Breakdown below ${level} on ${(v[j] / vs[j - 1]).toFixed(1)}x volume ${i - j} bar(s) ago failed: close ${x.c} back above it. Stop under the flush low ${flush}.`,
          evidence: [{ fact: 'broken low', value: level }, { fact: 'flush low', value: flush }, { fact: 'breakdown volume / 20-bar avg', value: v[j] / vs[j - 1] }, { fact: 'bars since breakdown', value: i - j }],
        };
      }
      return null;
    },
  },
  {
    id: 'failed_breakout', version: '1.0.0', name: 'Failed breakout (fade, short)', tf: '5m',
    description: 'The opposite bet to a volume breakout: a bar closed above the prior N-bar high on heavy volume, and within a few bars price closes back below that broken high (the breakout failed). Short from the rejection, stop over the spike high, target a multiple of the risk. Paper only. Starts in research: shadow-tested, trades only if promoted on evidence.',
    regimes: ['range', 'trending_down'], direction: 'short',
    defaults: { lookback: 20, volMult: 2, reclaimBars: 3, stopBuf: 0.25, rr: 2, maxBars: 18 },
    grid: { lookback: [20, 36], volMult: [1.5, 2, 3], reclaimBars: [1, 3], rr: [1.5, 2, 3] },
    minBars: 60, seedStage: 'research',
    evaluate(b, p, ctx) {
      if (b.length < p.lookback + p.reclaimBars + 22) return null;
      const i = b.length - 1, x = b[i];
      if (!(x.c < x.o)) return null;
      const k = ctx ?? new IndCtx(b);
      const v = k.v, vs = k.volSma(20);
      for (let j = i - 1; j >= i - p.reclaimBars; j--) {
        const r = b[j], range = r.h - r.l;
        let level = -Infinity;
        for (let m = j - p.lookback; m < j; m++) level = Math.max(level, b[m].h);
        if (!(r.c > level && v[j] > p.volMult * vs[j - 1] && range > 0 && (r.c - r.l) / range >= 0.7)) continue;
        // the most recent breakout decides: this bar must be the FIRST close back below the broken high
        if (!(x.c < level)) return null;
        for (let m = j + 1; m < i; m++) if (b[m].c < level) return null;
        let spike = -Infinity;
        for (let m = j; m <= i; m++) spike = Math.max(spike, b[m].h);
        const a = k.atr(14);
        const stop = spike + p.stopBuf * a[i];
        if (!(stop > x.c)) return null;
        return {
          direction: 'short', ref: x.c, stop, target: x.c - p.rr * (stop - x.c), maxBars: p.maxBars, barTime: x.t,
          rationale: `Breakout above ${level} on ${(v[j] / vs[j - 1]).toFixed(1)}x volume ${i - j} bar(s) ago failed: close ${x.c} back below it. Stop over the spike high ${spike}.`,
          evidence: [{ fact: 'broken high', value: level }, { fact: 'spike high', value: spike }, { fact: 'breakout volume / 20-bar avg', value: v[j] / vs[j - 1] }, { fact: 'bars since breakout', value: i - j }],
        };
      }
      return null;
    },
  },
];

/**
 * The same rules on a slower timeframe. Bigger bars mean wider ATR stops and targets, so the fixed round-trip fee
 * is a much smaller share of the target (the 5m versions lose most signals to the cost_vs_target check).
 * maxBars is in bars of the new timeframe. Seeded in research until walk-forward evidence promotes them.
 */
function onTf(base: StrategyDef, tf: Timeframe, over: { defaults?: Record<string, number>; grid?: Record<string, number[]>; seedStage?: 'paper' | 'research' } = {}): StrategyDef {
  return {
    ...base, id: `${base.id}_${tf}`, name: `${base.name} (${tf})`, tf,
    description: `${base.description} Runs on closed ${tf} bars.`,
    defaults: { ...base.defaults, ...over.defaults }, grid: { ...base.grid, ...over.grid }, seedStage: over.seedStage ?? 'research',
  };
}
const byId = (id: string) => STRATEGIES.find((s) => s.id === id)!;
export const HIGHER_TF: StrategyDef[] = [
  onTf(byId('trend_pullback'), '15m', { defaults: { maxBars: 32 } }),
  onTf(byId('trend_pullback'), '1h', { defaults: { maxBars: 24 } }),
  onTf(byId('trend_pullback_short'), '15m', { defaults: { maxBars: 32 } }),
  onTf(byId('trend_pullback_short'), '1h', { defaults: { maxBars: 24 } }),
  onTf(byId('breakout_volume'), '15m', { defaults: { lookback: 32, maxBars: 24 }, grid: { lookback: [24, 48] } }),
  onTf(byId('breakout_volume'), '1h', { defaults: { lookback: 24, volMult: 1.5, maxBars: 24 }, grid: { lookback: [24, 48], volMult: [1.5, 2] } }),
  onTf(byId('breakdown_volume'), '15m', { defaults: { lookback: 32, maxBars: 24 }, grid: { lookback: [24, 48] } }),
  onTf(byId('breakdown_volume'), '1h', { defaults: { lookback: 24, volMult: 1.5, maxBars: 24 }, grid: { lookback: [24, 48], volMult: [1.5, 2] } }),
  onTf(byId('mean_reversion_bb'), '15m', { defaults: { maxBars: 16 } }),
  onTf(byId('mean_reversion_bb'), '1h', { defaults: { maxBars: 12 } }),
  onTf(byId('mean_reversion_bb_short'), '15m', { defaults: { maxBars: 16 } }),
  onTf(byId('mean_reversion_bb_short'), '1h', { defaults: { maxBars: 12 } }),
  onTf(byId('failed_breakdown'), '15m', { defaults: { lookback: 32, maxBars: 24 }, grid: { lookback: [24, 48] } }),
  onTf(byId('failed_breakdown'), '1h', { defaults: { lookback: 24, volMult: 1.5, maxBars: 24 }, grid: { lookback: [24, 48], volMult: [1.5, 2] } }),
  onTf(byId('failed_breakout'), '15m', { defaults: { lookback: 32, maxBars: 24 }, grid: { lookback: [24, 48] } }),
  onTf(byId('failed_breakout'), '1h', { defaults: { lookback: 24, volMult: 1.5, maxBars: 24 }, grid: { lookback: [24, 48], volMult: [1.5, 2] } }),
];
STRATEGIES.push(...HIGHER_TF);

/**
 * Hourly long strategies from the Dec 2026 strategy hunt: 2 years of Coinbase 1h bars on all 16 coins, parameters chosen
 * on year 1 and checked on year 2, each compared with random-timing longs under the same exits. In two bear years
 * (every coin fell 50-90%) random longs lost about 0.15R a trade at futures fees; these two made about +0.1 to +0.16R in
 * BOTH years, on 9-12 of 16 coins. At AXON's spot fees they only broke even (fees eat about 0.1R), so they seed in
 * research: shadow-tracked at spot and futures costs, promoted only if forward evidence clears the usual bar.
 * Shorts were tested too and dropped: they made money only because everything fell, no better than random shorts.
 *
 * Take-profit at 6R since Dec 18 2026 (was 4R). scripts/exit-test.ts replayed both over two years on 40 coins with the
 * 30% market filter: 6R made +0.32R a trade against +0.25R, better in both halves, for both strategies and on 24 of 40
 * coins, about the same drawdown. Trailing stops all did worse than a fixed target. The gain leans on rally quarters.
 */
const SWING_1H: StrategyDef[] = [
  {
    id: 'breakout_week', version: '1.0.0', name: 'Weekly breakout (long) (1h)', tf: '1h', seedStage: 'research',
    description: 'Buy the first hourly close above the highest high of the previous week (168 bars): a time-series trend entry with a wide ATR stop.',
    regimes: ['trending_up', 'trending_down', 'range'], direction: 'long',
    // rr 6 since Dec 18 2026 (was 4): scripts/exit-test.ts, see the note above SWING_1H
    defaults: { n: 168, atrMult: 3, rr: 6, maxBars: 48 },
    grid: { n: [120, 168, 240], atrMult: [2, 3], rr: [3, 4, 6], maxBars: [48, 168] },
    minBars: 250,
    evaluate(b, p, ctx) {
      if (b.length < p.n + 20) return null;
      const k = ctx ?? new IndCtx(b);
      const i = b.length - 1, x = b[i], prev = b[i - 1];
      const hi = k.priorHigh(p.n);
      if (!(x.c > hi)) return null;
      let prevHi = -Infinity; // the n bars before the previous bar: was the previous close already through?
      for (let j = i - 1 - p.n; j < i - 1; j++) if (b[j].h > prevHi) prevHi = b[j].h;
      if (prev.c > prevHi) return null;
      const a = k.atr(14)[i];
      if (!(a > 0)) return null;
      const stop = x.c - p.atrMult * a;
      return {
        direction: 'long', ref: x.c, stop, target: x.c + p.rr * (x.c - stop), maxBars: p.maxBars, barTime: x.t,
        rationale: `Weekly breakout: close ${x.c} above the ${p.n}-bar high ${hi}.`,
        evidence: [{ fact: `${p.n}-bar high`, value: hi }, { fact: 'ATR14', value: a }],
      };
    },
  },
  {
    id: 'momentum_24h', version: '1.0.0', name: '24h momentum (long) (1h)', tf: '1h', seedStage: 'research',
    description: 'Buy when the move over the last lb hours first exceeds z volatility units (ATR14 x sqrt(lb)): follow an unusually strong rise.',
    regimes: ['trending_up', 'trending_down', 'range'], direction: 'long',
    // rr 6 since Dec 18 2026 (was 4): scripts/exit-test.ts, see the note above SWING_1H
    defaults: { z: 1.5, lb: 24, atrMult: 3, rr: 6, maxBars: 48 },
    grid: { z: [1.25, 1.5, 2], lb: [24, 48], atrMult: [2, 3], rr: [2, 4, 6] },
    minBars: 120,
    evaluate(b, p, ctx) {
      const i = b.length - 1;
      if (i < p.lb + 20) return null;
      const k = ctx ?? new IndCtx(b);
      const a = k.atr(14)[i];
      if (!(a > 0)) return null;
      const unit = a * Math.sqrt(p.lb);
      const m = (b[i].c - b[i - p.lb].c) / unit, mPrev = (b[i - 1].c - b[i - 1 - p.lb].c) / unit;
      if (!(m > p.z) || mPrev > p.z) return null;
      const x = b[i], stop = x.c - p.atrMult * a;
      return {
        direction: 'long', ref: x.c, stop, target: x.c + p.rr * (x.c - stop), maxBars: p.maxBars, barTime: x.t,
        rationale: `${p.lb}h momentum: move of ${m.toFixed(2)} volatility units (threshold ${p.z}).`,
        evidence: [{ fact: `${p.lb}h move (ATR·sqrt units)`, value: m }, { fact: 'ATR14', value: a }],
      };
    },
  },
];
STRATEGIES.push(...SWING_1H);

/** Longest a widened trade's time stop may stretch, as a multiple of the strategy's own maxBars. */
const MAX_HOLD_STRETCH = 4;
/**
 * Never let a stop sit closer to the entry than `mult` round-trip costs. The raw ATR and swing stops were often about
 * 0.45% away while a losing round trip costs about 0.46% (maker in, taker stop out, slippage), so fees alone were about
 * 1R and a stopped trade lost about 2R. Backtests of every strategy over all 16 coins (Dec 2026, read-only replay of
 * the cached bars) showed a floor of 4 costs cutting the average loss per trade on the 5m strategies by 60-90%, and
 * helping or holding steady on every 15m and 1h variant. The target stretches by the same factor so reward:risk is
 * unchanged; the time stop stretches too (at most MAX_HOLD_STRETCH times), because a wider move needs longer to happen.
 * Pure function of the signal, so research caching stays valid.
 */
export function applyCostFloor(sig: StrategySignal | null, mult = STOP_COST_MULT, cost = ROUND_TRIP_COST): StrategySignal | null {
  if (!sig || !(mult > 0) || !(cost > 0)) return sig;
  const short = sig.direction === 'short';
  const dist = short ? sig.stop - sig.ref : sig.ref - sig.stop;
  const floor = mult * cost * sig.ref;
  if (!(dist > 0) || dist >= floor) return sig;
  const f = floor / dist;
  const reward = Math.abs(sig.target - sig.ref) * f;
  const target = short ? sig.ref - reward : sig.ref + reward;
  if (!(target > 0)) return null;
  return {
    ...sig, stop: short ? sig.ref + floor : sig.ref - floor, target, maxBars: Math.max(1, Math.round(sig.maxBars * Math.min(MAX_HOLD_STRETCH, f))),
    evidence: [...sig.evidence, { fact: `stop widened ${f.toFixed(1)}x to ${mult} round-trip costs (${((floor / sig.ref) * 100).toFixed(2)}%)`, value: floor / sig.ref }],
  };
}
// Every registered strategy (live, shadow and research alike) goes through the floor, so all three test the same trade.
for (const s of STRATEGIES) {
  const raw = s.evaluate;
  s.evaluate = (b, p, ctx) => applyCostFloor(raw.call(s, b, p, ctx));
}
export const strategyById = new Map(STRATEGIES.map((s) => [s.id, s]));
void L;

/** Bar length of a strategy's own timeframe (5m when the strategy is unknown). */
export function strategyBarMs(strategyId: string | null | undefined): number {
  return tfMs(strategyById.get(String(strategyId ?? '').split('@')[0])?.tf ?? '5m');
}

/** How long a resting limit entry for this strategy may wait. 5m strategies use the policy TTL (120 s by default);
 *  15m and 1h strategies wait one bar of their own timeframe, which is what the backtest's limitTtlBars = 1 models. */
export function entryTtlMs(strategyId: string | null | undefined, policyTtlMs: number): number {
  const tf = strategyById.get(String(strategyId ?? '').split('@')[0])?.tf;
  return tf && tf !== '5m' ? Math.max(policyTtlMs, tfMs(tf)) : policyTtlMs;
}
