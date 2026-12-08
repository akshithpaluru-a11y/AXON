// Deterministic, versioned strategy functions. A strategy sees ONLY closed bars up to the decision bar and
// returns a hypothesis with explicit entry reference, stop (invalidation), target and time stop.
// Long and short: a short signal has its stop ABOVE the reference price and its target BELOW it. Shorts are paper
// only (sell first, buy back later, with a modelled borrow fee); the Alpaca mirror skips them.
import type { Candle } from '../../shared/types';
import { ema, rsi, atr, sma, bollinger } from '../../shared/indicators';
import { tfMs, type Timeframe } from '../../shared/timeframes';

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
  evaluate(bars: Candle[], p: Record<string, number>): StrategySignal | null;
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
    evaluate(b, p) {
      if (b.length < Math.max(p.slow + 10, 60)) return null;
      const c = b.map((x) => x.c);
      const ef = ema(c, p.fast), es = ema(c, p.slow), r = rsi(c, 14), a = atr(b.map((x) => x.h), b.map((x) => x.l), c, 14);
      const i = b.length - 1, x = b[i];
      if (!(ef[i] > es[i] && es[i] > es[i - 6])) return null;
      if (!(x.l <= ef[i] * 1.001 && x.c > ef[i] && x.c > x.o)) return null;
      if (!(r[i] >= p.rsiLo && r[i] <= p.rsiHi)) return null;
      const swing = Math.min(...b.slice(-5).map((y) => y.l));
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
    evaluate(b, p) {
      if (b.length < p.lookback + 20) return null;
      const c = b.map((x) => x.c), v = b.map((x) => x.v);
      const a = atr(b.map((x) => x.h), b.map((x) => x.l), c, 14), vs = sma(v, 20);
      const i = b.length - 1, x = b[i];
      const priorHigh = Math.max(...b.slice(i - p.lookback, i).map((y) => y.h));
      const range = x.h - x.l;
      if (!(x.c > priorHigh && v[i] > p.volMult * vs[i - 1] && range > 0 && (x.c - x.l) / range >= 0.7)) return null;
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
    evaluate(b, p) {
      if (b.length < 40) return null;
      const c = b.map((x) => x.c);
      const bb = bollinger(c, p.n, p.k), r = rsi(c, 14), a = atr(b.map((x) => x.h), b.map((x) => x.l), c, 14);
      const i = b.length - 1, x = b[i];
      if (!(x.c < bb.lower[i] && r[i] < p.rsiMax)) return null;
      const stop = x.c - p.atrMult * a[i];
      const target = bb.mid[i];
      if (!(target > x.c && stop < x.c)) return null;
      return {
        direction: 'long', ref: x.c, stop, target, maxBars: p.maxBars, barTime: x.t,
        rationale: `Close ${x.c} below lower band ${bb.lower[i].toFixed(4)} (k=${p.k}); RSI ${r[i].toFixed(1)}; target mid band.`,
        evidence: [{ fact: 'BB lower', value: bb.lower[i] }, { fact: 'BB mid', value: bb.mid[i] }, { fact: 'RSI14', value: r[i] }],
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
    evaluate(b, p) {
      if (b.length < Math.max(p.slow + 10, 60)) return null;
      const c = b.map((x) => x.c);
      const ef = ema(c, p.fast), es = ema(c, p.slow), r = rsi(c, 14), a = atr(b.map((x) => x.h), b.map((x) => x.l), c, 14);
      const i = b.length - 1, x = b[i];
      if (!(ef[i] < es[i] && es[i] < es[i - 6])) return null;
      if (!(x.h >= ef[i] * 0.999 && x.c < ef[i] && x.c < x.o)) return null;
      if (!(r[i] >= p.rsiLo && r[i] <= p.rsiHi)) return null;
      const swing = Math.max(...b.slice(-5).map((y) => y.h));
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
    evaluate(b, p) {
      if (b.length < p.lookback + 20) return null;
      const c = b.map((x) => x.c), v = b.map((x) => x.v);
      const a = atr(b.map((x) => x.h), b.map((x) => x.l), c, 14), vs = sma(v, 20);
      const i = b.length - 1, x = b[i];
      const priorLow = Math.min(...b.slice(i - p.lookback, i).map((y) => y.l));
      const range = x.h - x.l;
      if (!(x.c < priorLow && v[i] > p.volMult * vs[i - 1] && range > 0 && (x.h - x.c) / range >= 0.7)) return null;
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
    evaluate(b, p) {
      if (b.length < 40) return null;
      const c = b.map((x) => x.c);
      const bb = bollinger(c, p.n, p.k), r = rsi(c, 14), a = atr(b.map((x) => x.h), b.map((x) => x.l), c, 14);
      const i = b.length - 1, x = b[i];
      if (!(x.c > bb.upper[i] && r[i] > p.rsiMin)) return null;
      const stop = x.c + p.atrMult * a[i];
      const target = bb.mid[i];
      if (!(target < x.c && stop > x.c)) return null;
      return {
        direction: 'short', ref: x.c, stop, target, maxBars: p.maxBars, barTime: x.t,
        rationale: `Close ${x.c} above upper band ${bb.upper[i].toFixed(4)} (k=${p.k}); RSI ${r[i].toFixed(1)}; target mid band.`,
        evidence: [{ fact: 'BB upper', value: bb.upper[i] }, { fact: 'BB mid', value: bb.mid[i] }, { fact: 'RSI14', value: r[i] }],
      };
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
];
STRATEGIES.push(...HIGHER_TF);
export const strategyById = new Map(STRATEGIES.map((s) => [s.id, s]));
void L;

/** How long a resting limit entry for this strategy may wait. 5m strategies use the policy TTL (120 s by default);
 *  15m and 1h strategies wait one bar of their own timeframe, which is what the backtest's limitTtlBars = 1 models. */
export function entryTtlMs(strategyId: string | null | undefined, policyTtlMs: number): number {
  const tf = strategyById.get(String(strategyId ?? '').split('@')[0])?.tf;
  return tf && tf !== '5m' ? Math.max(policyTtlMs, tfMs(tf)) : policyTtlMs;
}
