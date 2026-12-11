// Operator trades ("long BTC for a week"): the stop comes from daily volatility, the take-profit is a multiple of it,
// and the hold time is the requested number of days.
import { expect, test } from 'bun:test';
import { dailyAtr, planManual } from '../server/trading/manual';

const H = 3_600_000, D = 24 * H;
// 20 days of hourly bars; each day ranges 100..110 and closes at 105, so every daily true range is 10
const hourly = Array.from({ length: 20 * 24 }, (_, i) => {
  const hr = i % 24;
  return { t: i * H, o: 105, h: hr === 5 ? 110 : 105, l: hr === 17 ? 100 : 105, c: 105, v: 1 };
});

test('daily ATR is built from hourly bars grouped by UTC day', () => {
  const v = dailyAtr(hourly)!;
  expect(v.days).toBe(20);
  expect(v.atr).toBeCloseTo(10, 9);
  expect(dailyAtr(hourly.slice(0, 10 * 24))).toBeNull(); // fewer than 15 days: no 14-day ATR
});

test('a long: stop 1.5 daily ATRs below, take-profit 3x that above, timer in days', () => {
  const p = planManual({ side: 'long', ref: 100, atr: 4, days: 7, t: 0 });
  expect(p.stop).toBeCloseTo(94, 9);
  expect(p.target).toBeCloseTo(118, 9);
  expect(p.stopPct).toBeCloseTo(0.06, 9);
  expect(p.timeStopAt).toBe(7 * D);
});

test('a short mirrors it; an explicit stop percentage wins; no volatility and no stop is refused', () => {
  const s = planManual({ side: 'short', ref: 100, atr: 4, days: 1, t: 0, targetR: 2 });
  expect(s.stop).toBeCloseTo(106, 9);
  expect(s.target).toBeCloseTo(88, 9);
  expect(planManual({ side: 'long', ref: 200, stopPct: 0.1, days: 7, t: 0 }).stop).toBeCloseTo(180, 9);
  expect(() => planManual({ side: 'long', ref: 100, days: 7 })).toThrow('need a stop');
});
