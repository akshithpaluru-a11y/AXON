// The research engine computes each signal once per (bar, parameter set) and shares indicators across parameter sets.
// That must be invisible: the same signals as a fresh evaluate() on each window, and the same backtests as without the
// cache. (A frozen-market benchmark also checked 54 full walk-forwards hash-identical before this change shipped.)
import { describe, expect, test } from 'bun:test';
import type { Candle } from '../shared/types';
import { STRATEGIES, IndCtx } from '../server/trading/strategies';
import { backtest, walkForward, WINDOW, DEFAULT_BT, type SignalCache } from '../server/trading/backtest';

/** Seeded random walk with volatility bursts and volume spikes, so breakouts, pullbacks and band touches all occur. */
function market(n: number, seed: number): Candle[] {
  let s = seed >>> 0;
  const rnd = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2 ** 32);
  const out: Candle[] = [];
  let c = 100;
  for (let i = 0; i < n; i++) {
    const vol = 0.002 * (1 + 3 * (Math.sin(i / 37) > 0.7 ? 1 : 0)) * (0.5 + rnd());
    const o = c;
    c = Math.max(1, o * (1 + (rnd() - 0.5) * 2 * vol + 0.0003 * Math.sin(i / 90)));
    const h = Math.max(o, c) * (1 + rnd() * vol), l = Math.min(o, c) * (1 - rnd() * vol);
    out.push({ t: i * 300_000, o, h, l, c, v: 10 * (rnd() < 0.05 ? 4 + 4 * rnd() : 0.5 + rnd()), complete: true });
  }
  return out;
}
const combos = (s: (typeof STRATEGIES)[number]) => {
  let out: Record<string, number>[] = [{ ...s.defaults }];
  for (const [k, vs] of Object.entries(s.grid)) out = out.flatMap((p) => vs.map((v) => ({ ...p, [k]: v })));
  return out;
};

describe('research engine', () => {
  const bars = market(900, 7);
  test('a shared indicator context gives exactly the signals a fresh evaluate() gives, for every strategy and combo', () => {
    let fired = 0;
    for (const s of STRATEGIES) {
      const ps = combos(s);
      for (let i = s.minBars; i < bars.length; i += 3) {
        const w = bars.slice(Math.max(0, i + 1 - WINDOW), i + 1);
        const ctx = new IndCtx(w);
        for (const p of ps) {
          const shared = s.evaluate(w, p, ctx);
          expect(shared).toEqual(s.evaluate(w, p));
          if (shared) fired++;
        }
      }
    }
    expect(fired).toBeGreaterThan(50); // the market above really exercises the signal paths
  });
  test('backtests with a cache reused across runs equal backtests without one', () => {
    for (const s of STRATEGIES.slice(0, 6)) {
      for (const p of combos(s).slice(0, 4)) {
        const cache: SignalCache = new Array(bars.length);
        const a = backtest(bars, s, p, DEFAULT_BT, 0, 600, cache); // fills the cache
        const b = backtest(bars, s, p, DEFAULT_BT, 300, bars.length, cache); // reuses part of it
        expect(a).toEqual(backtest(bars, s, p, DEFAULT_BT, 0, 600));
        expect(b).toEqual(backtest(bars, s, p, DEFAULT_BT, 300, bars.length));
      }
    }
  });
  test('walkForward still returns a full result', () => {
    const wf = walkForward(market(1600, 11), STRATEGIES[0], 4);
    expect(wf.folds.length).toBe(4);
    expect(wf.combosTried).toBe(combos(STRATEGIES[0]).length);
  });
});
