// Backtester honesty: no lookahead, next-bar-open entries, stop-first when stop and target share a bar, gap fills.
import { describe, expect, test } from 'bun:test';
import { backtest, type BtConfig } from '../server/trading/backtest';
import type { StrategyDef } from '../server/trading/strategies';
import type { Candle } from '../shared/types';

const cfg: BtConfig = { feeRate: 0, slippageBps: 0, riskPct: 0.01, maxPositionPct: 1, startEquity: 10_000 };
const flat = (n: number, p = 100): Candle[] => Array.from({ length: n }, (_, i) => ({ t: i * 300_000, o: p, h: p + 0.5, l: p - 0.5, c: p, v: 1 }));
// fires once, on the bar at index `at`, with fixed stop/target
const once = (at: number, stop: number, target: number, maxBars = 50): StrategyDef => ({
  id: 't', version: '0', name: 't', tf: '5m', description: '', regimes: [], defaults: {}, grid: {}, minBars: 1,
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
