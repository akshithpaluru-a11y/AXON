import { describe, expect, test } from 'bun:test';
import { RULES, occ, price, optRet, shareRet, type OptDay } from '../scripts/lib/options-sim';
import type { Bar, Day, Raw } from '../scripts/lib/intraday';

const D = '2024-06-14';                               // a Friday in New York summer time (UTC-4)
const OPEN = 570, LAST = 955;                         // 9:30 and the 15:55 bar
const utcSec = (m: number) => Date.UTC(2024, 5, 14) / 1000 + (m + 240) * 60;

/** A full session of 5-minute bars; `px(m)` gives each bar's close, opens chain from the previous close. */
function day(px: (m: number) => number, open = 100): Day {
  const bars: Bar[] = [];
  let prev = open;
  for (let m = OPEN; m <= LAST; m += 5) {
    const c = px(m);
    bars.push({ m, o: prev, h: Math.max(prev, c), l: Math.min(prev, c), c, v: 1000, vw: (prev + c) / 2 });
    prev = c;
  }
  return { d: D, bars };
}
/** Option bars from {minute: [open, close]}. */
const opt = (bars: Record<string, Record<number, [number, number]>>): OptDay => ({
  lo: 0, hi: 0,
  bars: Object.fromEntries(Object.entries(bars).map(([sym, xs]) => [sym, Object.entries(xs).map(([m, [o, c]]): Raw => [utcSec(Number(m)), o, Math.max(o, c), Math.min(o, c), c, 10, (o + c) / 2])])),
});

describe('option symbols', () => {
  test('OCC format', () => {
    expect(occ('2024-06-14', 'C', 540)).toBe('SPY240614C00540000');
    expect(occ('2025-01-03', 'P', 599.5)).toBe('SPY250103P00599500');
  });
});

describe('rules on 5-minute boundaries', () => {
  // opening range 100-101 (9:30-10:00), breakout close at 10:00 bar, back below the range at 11:40
  const breakout = day((m) => (m < 600 ? (m % 10 ? 100.2 : 100.8) : m === 600 ? 101.5 : m >= 700 ? 99.9 : 101.6), 100.5);

  test('opening-range breakout enters the bar after the breakout and exits the bar after a close back through', () => {
    expect(RULES.orb30(breakout, 100)).toEqual([{ side: 1, inM: 605, outM: 705 }]);
  });
  test('without a close back through it holds to the close', () => {
    const d = day((m) => (m < 600 ? (m % 10 ? 100.2 : 100.8) : 101.5), 100.5);
    expect(RULES.orb30(d, 100)).toEqual([{ side: 1, inM: 605, outM: null }]);
  });
  test('calls-only breakout skips a downside break and takes a later upside one', () => {
    const d = day((m) => (m < 600 ? (m % 10 ? 100.2 : 100.8) : m < 650 ? 99.5 : 101.5), 100.5);
    expect(RULES.orb30(d, 100)[0].side).toBe(-1);
    expect(RULES.orb30_long(d, 100)).toEqual([{ side: 1, inM: 655, outM: null }]);
  });
  test('the morning picks the side for the last 30 minutes', () => {
    const up = day(() => 100.5), down = day(() => 98.5);
    expect(RULES.momo_last30(up, 100)).toEqual([{ side: 1, inM: 930, outM: null }]);
    expect(RULES.momo_last30(down, 100)).toEqual([{ side: -1, inM: 930, outM: null }]);
    expect(RULES.momo_last30_long(down, 100)).toEqual([]);
  });
  test('gap fade needs a gap down of 0.5% or more', () => {
    expect(RULES.gap_fade(day(() => 99, 99), 100)).toEqual([{ side: 1, inM: 570, outM: null }]);
    expect(RULES.gap_fade(day(() => 99.8, 99.8), 100)).toEqual([]);
  });
});

describe('pricing a signal with real option bars', () => {
  const flat = day(() => 540.2, 540.2);            // SPY at 540.2 all day: at the money is 540
  const call = occ(D, 'C', 540), put2 = occ(D, 'P', 538);

  test('buys at the entry bar open and sells at the last trade near the close', () => {
    const od = opt({ [call]: { 570: [1.0, 1.1], 700: [1.4, 1.5], 955: [2.6, 2.5] } });
    const t = price(flat, od, { side: 1, inM: 570, outM: null }, 0, 960)!;
    expect(t).toMatchObject({ k: 540, pin: 1.0, pout: 2.5, settled: false });
    expect(optRet(t, 0.01)).toBeCloseTo(2.49 / 1.01 - 1, 10);
  });
  test('falls back to intrinsic value when nothing traded after 15:50', () => {
    const od = opt({ [call]: { 570: [1.0, 1.1], 900: [0.4, 0.3] } });
    const t = price(flat, od, { side: 1, inM: 570, outM: null }, 0, 960)!;
    expect(t.settled).toBe(true);
    expect(t.pout).toBeCloseTo(0.2, 10);            // 540.2 - 540
  });
  test('a put $2 out of the money uses the strike below', () => {
    const od = opt({ [put2]: { 600: [0.5, 0.45], 955: [0.01, 0.01] } });
    const t = price(flat, od, { side: -1, inM: 600, outM: null }, 2, 960)!;
    expect(t.k).toBe(538);
    expect(optRet(t, 0.01)).toBe(-1);               // worth less than the cost: everything lost, never below
  });
  test('takes the first trade within 10 minutes of the entry, otherwise no trade', () => {
    const late = opt({ [call]: { 580: [1.2, 1.2], 955: [1.0, 1.0] } });
    expect(price(flat, late, { side: 1, inM: 570, outM: null }, 0, 960)!.pin).toBe(1.2);
    const tooLate = opt({ [call]: { 585: [1.2, 1.2], 955: [1.0, 1.0] } });
    expect(price(flat, tooLate, { side: 1, inM: 570, outM: null }, 0, 960)).toBeNull();
  });
  test('a mid-day exit sells at that bar open; shares use the same times', () => {
    const od = opt({ [call]: { 605: [1.0, 1.0], 705: [0.7, 0.6] } });
    const d = day((m) => (m < 700 ? 540.2 : 539.5), 540.2);
    const t = price(d, od, { side: 1, inM: 605, outM: 705 }, 0, 960)!;
    expect(t.pout).toBe(0.7);
    expect(shareRet(t, 0)).toBeCloseTo(539.5 / 540.2 - 1, 10);
  });
});
