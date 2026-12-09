// 15m/1h strategy variants: they seed at the stage they declare, run the same rules as their 5m base, and resting limit
// entries for them wait one bar of their own timeframe (what the backtest models), not the 5m policy TTL.
import { beforeAll, describe, expect, test } from 'bun:test';
import { openDb } from '../server/core/db';
import { seedStrategies, listStrategies, paperApproved } from '../server/trading/research';
import { STRATEGIES, HIGHER_TF, strategyById, entryTtlMs } from '../server/trading/strategies';

beforeAll(() => { openDb(':memory:'); seedStrategies(); });

describe('higher-timeframe variants', () => {
  test('each variant is registered under its own id and timeframe', () => {
    expect(HIGHER_TF.length).toBe(16);
    for (const s of HIGHER_TF) {
      expect(s.id.endsWith(`_${s.tf}`)).toBe(true);
      expect(['15m', '1h']).toContain(s.tf);
      expect(strategyById.get(s.id)).toBe(s);
    }
    expect(new Set(STRATEGIES.map((s) => s.id)).size).toBe(STRATEGIES.length);
  });

  test('a variant evaluates with its base strategy rules', () => {
    const base = strategyById.get('trend_pullback')!;
    const v = strategyById.get('trend_pullback_1h')!;
    // Both go through the same cost floor wrapper, so compare behaviour: identical signals on identical bars.
    const bars = Array.from({ length: 400 }, (_, i) => {
      const c = 100 + 8 * Math.sin(i / 9) + i * 0.05;
      return { t: i * 300_000, o: c - 0.2, h: c + 0.6, l: c - 0.6, c, v: 100 + (i % 7) * 30, complete: true };
    });
    for (let i = base.minBars; i <= bars.length; i += 7) {
      const w = bars.slice(Math.max(0, i - 300), i);
      expect(v.evaluate(w, base.defaults)).toEqual(base.evaluate(w, base.defaults));
    }
    expect(v.direction).toBe(base.direction);
    expect(v.regimes).toEqual(base.regimes);
  });

  test('seeding honours seedStage: research variants are not paper-approved', () => {
    const rows = new Map(listStrategies().map((r) => [r.id, r]));
    for (const s of STRATEGIES) {
      const r = rows.get(s.id)!;
      const want = s.seedStage ?? 'paper';
      expect(r.stage).toBe(want);
      expect(paperApproved(r)).toBe(want === 'paper');
      expect(r.tf).toBe(s.tf);
    }
  });

  test('limit entry TTL: policy TTL on 5m, one bar of the strategy timeframe on 15m/1h', () => {
    expect(entryTtlMs('trend_pullback@1.0.0', 120_000)).toBe(120_000);
    expect(entryTtlMs('trend_pullback_15m@1.0.0', 120_000)).toBe(15 * 60_000);
    expect(entryTtlMs('breakout_volume_1h@1.0.0', 120_000)).toBe(60 * 60_000);
    expect(entryTtlMs('unknown@1', 120_000)).toBe(120_000);
    expect(entryTtlMs(null, 90_000)).toBe(90_000);
  });
});
