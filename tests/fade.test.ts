// Fade strategies take the other side of a failed volume breakout/breakdown, and only on the FIRST close back through the
// broken level. They seed in research (shadow-tested, never routed until promoted on evidence).
import { describe, expect, test } from 'bun:test';
import type { Candle } from '../shared/types';
import { strategyById } from '../server/trading/strategies';

const quiet = (n: number): Candle[] => Array.from({ length: n }, (_, i) => ({ t: i * 300_000, o: 100, h: 100.3, l: 99.7, c: 100, v: 10 }));
const bar = (i: number, o: number, h: number, l: number, c: number, v = 10): Candle => ({ t: i * 300_000, o, h, l, c, v });
const fd = strategyById.get('failed_breakdown')!, fo = strategyById.get('failed_breakout')!;

describe('failed_breakdown (long)', () => {
  const base = () => { const b = quiet(80); b.push(bar(80, 100, 100.05, 98, 98.1, 60)); return b; }; // flush below 99.7 on 6x volume
  test('the first close back above the broken low goes long, stop under the flush low', () => {
    const b = [...base(), bar(81, 98.2, 99.2, 98.1, 99.0), bar(82, 99.0, 100.1, 98.9, 99.9)];
    const s = fd.evaluate(b, fd.defaults)!;
    expect(s.direction).toBe('long');
    expect(s.ref).toBe(99.9);
    expect(s.stop).toBeLessThan(98); // flush low 98 minus a quarter ATR
    expect(s.target).toBeCloseTo(99.9 + fd.defaults.rr * (99.9 - s.stop), 10);
    expect(s.evidence.find((e) => e.fact === 'broken low')!.value).toBe(99.7);
  });
  test('no signal on a second close above, a red reclaim bar, a stale breakdown, or without the volume', () => {
    const twice = [...base(), bar(81, 98.2, 100, 98.1, 99.8), bar(82, 99.8, 100.2, 99.7, 100.1)];
    expect(fd.evaluate(twice, fd.defaults)).toBeNull();
    const red = [...base(), bar(81, 100.2, 100.3, 99.6, 99.9)];
    expect(fd.evaluate(red, fd.defaults)).toBeNull();
    const stale = [...base(), ...[81, 82, 83].map((i) => bar(i, 98.2, 98.6, 98.1, 98.4)), bar(84, 98.4, 100, 98.3, 99.9)];
    expect(fd.evaluate(stale, fd.defaults)).toBeNull(); // breakdown 4 bars back, reclaimBars 3
    const thin = quiet(80); thin.push(bar(80, 100, 100.05, 98, 98.1, 12), bar(81, 98.2, 100, 98.1, 99.9));
    expect(fd.evaluate(thin, fd.defaults)).toBeNull();
  });
});

describe('failed_breakout (short)', () => {
  test('the first close back below the broken high goes short, stop over the spike high', () => {
    const b = quiet(80); b.push(bar(80, 100, 102, 99.95, 101.9, 60), bar(81, 101.8, 101.9, 99.5, 99.6));
    const s = fo.evaluate(b, fo.defaults)!;
    expect(s.direction).toBe('short');
    expect(s.stop).toBeGreaterThan(102);
    expect(s.target).toBeLessThan(s.ref);
  });
});

test('fades seed in research, never paper', () => {
  for (const id of ['failed_breakdown', 'failed_breakout', 'failed_breakdown_15m', 'failed_breakdown_1h', 'failed_breakout_15m', 'failed_breakout_1h']) {
    expect(strategyById.get(id)?.seedStage).toBe('research');
  }
});
