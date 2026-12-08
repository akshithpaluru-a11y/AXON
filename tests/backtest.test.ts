// Backtester honesty: no lookahead, next-bar-open entries, stop-first when stop and target share a bar, gap fills.
import { describe, expect, test } from 'bun:test';
import { backtest, type BtConfig } from '../server/trading/backtest';
import type { StrategyDef } from '../server/trading/strategies';
import type { Candle } from '../shared/types';

const cfg: BtConfig = { feeRate: 0, slippageBps: 0, riskPct: 0.01, maxPositionPct: 1, startEquity: 10_000 };
const flat = (n: number, p = 100): Candle[] => Array.from({ length: n }, (_, i) => ({ t: i * 300_000, o: p, h: p + 0.5, l: p - 0.5, c: p, v: 1 }));
// fires once, on the bar at index `at`, with fixed stop/target
const once = (at: number, stop: number, target: number, maxBars = 50): StrategyDef => ({
  id: 't', version: '0', name: 't', tf: '5m', description: '', regimes: [], direction: 'long', defaults: {}, grid: {}, minBars: 1,
  evaluate: (w) => (w[w.length - 1].t === at * 300_000 ? { direction: 'long', ref: w[w.length - 1].c, stop, target, maxBars, rationale: '', evidence: [], barTime: w[w.length - 1].t } : null),
});

describe('backtest', () => {
  test('entry fills at the NEXT bar open, not the signal bar close', () => {
    const bars = flat(10); bars[6].o = 101; bars[6].h = 101.5; bars[6].l = 100.5; bars[6].c = 101;
    const r = backtest(bars, once(5, 95, 120), {}, cfg);
    expect(r.trades[0].entry).toBe(101);
    expect(r.trades[0].entryT).toBe(6 * 300_000);
  });
  test('stop and target inside the same bar: stop is assumed first', () => {
    const bars = flat(10); bars[7] = { t: 7 * 300_000, o: 100, h: 110, l: 90, c: 100, v: 1 };
    const r = backtest(bars, once(5, 95, 105), {}, cfg);
    expect(r.trades[0].reason).toBe('stop');
    expect(r.trades[0].exit).toBe(95);
  });
  test('gap through the stop fills at the (worse) open', () => {
    const bars = flat(10); bars[7] = { t: 7 * 300_000, o: 90, h: 91, l: 89, c: 90, v: 1 };
    const r = backtest(bars, once(5, 95, 105), {}, cfg);
    expect(r.trades[0].reason).toBe('stop_gap');
    expect(r.trades[0].exit).toBe(90);
  });
  test('no lookahead: the strategy never sees bars after the decision bar', () => {
    const bars = flat(60);
    let maxSeen = -1, leaked = false;
    const spy: StrategyDef = { ...once(-1, 0, 0), evaluate: (w) => {
      const lastT = w[w.length - 1].t;
      if (lastT <= maxSeen) leaked = true; // windows must advance one closed bar at a time
      maxSeen = lastT; return null;
    } };
    // mutate the future after each evaluation: results must not depend on it
    backtest(bars, spy, {}, cfg);
    expect(leaked).toBe(false);
    expect(maxSeen).toBe(59 * 300_000);
    const a = backtest(bars, once(20, 95, 105), {}, cfg);
    const fut = bars.map((b, i) => (i > 21 ? { ...b, h: b.h + 50 } : b));
    const b = backtest(fut, once(20, 95, 105), {}, cfg);
    expect(a.trades[0].entry).toBe(b.trades[0].entry);
  });
  test('fees are charged on both legs', () => {
    const bars = flat(10); bars[7] = { t: 7 * 300_000, o: 100, h: 106, l: 99.6, c: 105, v: 1 };
    const r = backtest(bars, once(5, 95, 105), {}, { ...cfg, feeRate: 0.001 });
    const t = r.trades[0];
    expect(t.fees).toBeCloseTo(t.qty * 100 * 0.001 + t.qty * 105 * 0.001, 9);
    expect(t.pnl).toBeCloseTo((105 - 100) * t.qty - t.fees, 9);
  });
});

// Limit style mirrors the paper engine: post-only buy at the signal close, filled only by a trade-through.
describe('backtest: limit entries', () => {
  const lcfg: BtConfig = { ...cfg, orderStyle: 'limit', feeRate: 0.0025, makerFeeRate: 0.0015, limitTtlBars: 1 };
  // every bar trades 100..100.5, so a resting bid at 100 is touched but never traded through
  const tight = (n: number): Candle[] => Array.from({ length: n }, (_, i) => ({ t: i * 300_000, o: 100, h: 100.5, l: 100, c: 100, v: 1 }));
  const bar = (i: number, o: number, h: number, l: number, c: number): Candle => ({ t: i * 300_000, o, h, l, c, v: 1 });

  test('a touch of the limit is not a fill: the entry is missed and no trade is taken', () => {
    const r = backtest(tight(10), once(5, 95, 105), {}, lcfg);
    expect(r.trades.length).toBe(0);
    expect(r.missed).toEqual([{ t: 6 * 300_000, limit: 100 }]);
    expect(r.metrics.fillRate).toBe(0);
  });
  test('a trade-through fills at the limit price (not the open), paying the maker fee', () => {
    const bars = tight(12); bars[6] = bar(6, 100.4, 100.6, 99.8, 100.2);
    const r = backtest(bars, once(5, 95, 120, 3), {}, lcfg);
    const t = r.trades[0];
    expect(t.entry).toBe(100);
    expect(t.entryT).toBe(6 * 300_000);
    expect(t.reason).toBe('time_stop');
    expect(t.fees).toBeCloseTo(t.qty * 100 * 0.0015 + t.qty * 100 * 0.0025, 9); // maker in, taker out
    expect(r.metrics.fillRate).toBe(1);
  });
  test('the order expires after limitTtlBars; a later trade-through does not resurrect it', () => {
    const bars = tight(12); bars[7] = bar(7, 100, 100.5, 99, 99.5);
    expect(backtest(bars, once(5, 95, 120), {}, lcfg).trades.length).toBe(0);
    const r2 = backtest(bars, once(5, 95, 120), {}, { ...lcfg, limitTtlBars: 2 });
    expect(r2.trades[0].entryT).toBe(7 * 300_000);
  });
  test('on the fill bar the target is not credited (its high may precede the fill), but the stop is', () => {
    const up = tight(12); up[6] = bar(6, 100.5, 110, 99.5, 101); // dips through 100 and spikes through the 105 target
    expect(backtest(up, once(5, 95, 105), {}, lcfg).trades[0].exitT).toBeGreaterThan(6 * 300_000);
    const dn = tight(12); dn[6] = bar(6, 100, 100.2, 94, 96); // fills, then trades through the 95 stop in the same bar
    const t = backtest(dn, once(5, 95, 105), {}, lcfg).trades[0];
    expect(t.reason).toBe('stop');
    expect(t.exitT).toBe(6 * 300_000);
  });
  test('the take-profit is a resting maker sell: a touch is not a fill, a trade-through fills at the target', () => {
    const bars = tight(12); bars[6] = bar(6, 100, 100.2, 99.9, 100.1);
    bars[7] = bar(7, 101, 105, 100.5, 104); // touches 105 only
    bars[8] = bar(8, 104, 105.3, 103, 105); // trades through 105
    const t = backtest(bars, once(5, 95, 105), {}, lcfg).trades[0];
    expect(t.exitT).toBe(8 * 300_000);
    expect(t.exit).toBe(105);
    expect(t.fees).toBeCloseTo(t.qty * 100 * 0.0015 + t.qty * 105 * 0.0015, 9);
  });
  test('a gap below the limit fills at the limit, and a gap below the stop exits at the open', () => {
    const bars = tight(12); bars[6] = bar(6, 93, 94, 92, 93);
    const t = backtest(bars, once(5, 95, 105), {}, lcfg).trades[0];
    expect(t.entry).toBe(100);
    expect(t.reason).toBe('stop_gap');
    expect(t.exit).toBe(93);
  });
});
