// Hourly long strategies from the Dec 2026 strategy hunt: weekly breakout and 24h momentum. They seed in research
// (shadow-tracked, never paper-traded until promoted), fire once on the first bar that crosses their threshold, and their
// stops respect the cost floor like every other strategy.
import { beforeAll, describe, expect, test } from 'bun:test';
import { openDb } from '../server/core/db';
import { seedStrategies, listStrategies, paperApproved } from '../server/trading/research';
import { strategyById } from '../server/trading/strategies';
import { ROUND_TRIP_COST, STOP_COST_MULT } from '../server/trading/exec-config';
import type { Candle } from '../shared/types';

beforeAll(() => { openDb(':memory:'); seedStrategies(); });

const H = 3_600_000;
const bar = (i: number, c: number, half = 0.5): Candle => ({ t: i * H, o: c, h: c + half, l: c - half, c, v: 100, complete: true });
/** Every bar index where the strategy signals, evaluated on the live 300-bar trailing window. */
function fires(id: string, bars: Candle[]) {
  const s = strategyById.get(id)!;
  const out: number[] = [];
  for (let i = s.minBars; i < bars.length; i++) if (s.evaluate(bars.slice(Math.max(0, i + 1 - 300), i + 1), s.defaults)) out.push(i);
  return out;
}

describe('hourly swing strategies', () => {
  test('both are hourly longs that seed in research, so they are shadow-only until promoted', () => {
    const rows = new Map(listStrategies().map((r) => [r.id, r]));
    for (const id of ['breakout_week', 'momentum_24h']) {
      const s = strategyById.get(id)!;
      expect(s.tf).toBe('1h');
      expect(s.direction).toBe('long');
      expect(rows.get(id)!.stage).toBe('research');
      expect(paperApproved(rows.get(id)!)).toBe(false);
    }
  });

  test('weekly breakout fires on the first close above the prior 168-bar high, not again while it stays above', () => {
    const bars = Array.from({ length: 300 }, (_, i) => bar(i, 100 + Math.sin(i / 5)));
    bars.push(bar(300, 104), bar(301, 105), bar(302, 106));
    expect(fires('breakout_week', bars)).toEqual([300]);
    const sig = strategyById.get('breakout_week')!.evaluate(bars.slice(1, 301), strategyById.get('breakout_week')!.defaults)!;
    expect(sig.direction).toBe('long');
    expect(sig.ref - sig.stop).toBeGreaterThanOrEqual(STOP_COST_MULT * ROUND_TRIP_COST * sig.ref * (1 - 1e-9));
    expect(sig.target - sig.ref).toBeCloseTo(6 * (sig.ref - sig.stop), 9); // take-profit at 6R since Dec 18 (exit-test.ts)
  });

  test('24h momentum fires once, when the 24-bar rise first passes 1.5 volatility units', () => {
    const bars = Array.from({ length: 200 }, (_, i) => bar(i, 100 + 0.3 * Math.sin(i)));
    for (let k = 1; k <= 30; k++) bars.push(bar(199 + k, 100 + 0.5 * k)); // steady climb: crosses the threshold once
    const f = fires('momentum_24h', bars);
    expect(f.length).toBe(1);
    expect(f[0]).toBeGreaterThan(200);
  });

  test('no signal in a quiet range', () => {
    const bars = Array.from({ length: 400 }, (_, i) => bar(i, 100 + Math.sin(i / 7)));
    expect(fires('breakout_week', bars)).toEqual([]);
    expect(fires('momentum_24h', bars)).toEqual([]);
  });
});
