// The account simulation behind scripts/entry-test.ts, exit-test.ts and market-filter-test.ts.
import { describe, expect, test } from 'bun:test';
import { account, LIVE_CAPS, type AccountTrade } from '../scripts/lib/account';

const T = (asset: string, entryT: number, exitT: number, r: number, stopFrac = 0.05, w?: number): AccountTrade => ({ asset, entryT, exitT, r, stopFrac, w });

describe('research account', () => {
  test('trades open together are sized on the same booked equity, not on each other\'s profit', () => {
    expect(account([T('A', 0, 10, 4), T('B', 1, 10, 4)]).ret).toBeCloseTo(2 * 0.0025 * 4, 12); // not (1.01)^2 - 1
    expect(account([T('A', 0, 10, 4), T('B', 11, 20, 4)]).ret).toBeCloseTo(1.01 ** 2 - 1, 12); // one after the other does compound
  });

  test('a tight stop hits the 15% position cap, so the trade risks less than 0.25%', () => {
    expect(account([T('A', 0, 1, 1, 0.01)]).ret).toBeCloseTo(0.15 * 0.01, 12);
    expect(account([T('A', 0, 1, 1, 0.05, 0.5)]).ret).toBeCloseTo(0.00125, 12); // half size
  });

  test('refuses a trade past 100% exposure, past the open limit, or in a coin already held', () => {
    const tight = Array.from({ length: 8 }, (_, i) => T(`C${i}`, i, 100, 1, 0.01)); // 15% each: six fit
    expect(account(tight).n).toBe(6);
    const wide = Array.from({ length: 25 }, (_, i) => T(`C${i}`, i, 100, 1, 0.1)); // 2.5% each
    expect(account(wide).n).toBe(20);
    expect(account(wide, { ...LIVE_CAPS, open: 12 }).n).toBe(12);
    expect(account([T('A', 0, 10, 1), T('A', 5, 15, 1), T('A', 11, 20, 1)]).n).toBe(2);
  });

  test('a trade that ends in the bar another begins still held its place when that order went in', () => {
    const two = { ...LIVE_CAPS, open: 1 };
    expect(account([T('A', 0, 10, 1), T('B', 10, 20, 1)], two).n).toBe(1);
    expect(account([T('A', 0, 10, 1), T('B', 11, 20, 1)], two).n).toBe(2);
    expect(account([T('A', 0, 10, 4), T('B', 10, 20, 4)]).ret).toBeCloseTo(2 * 0.0025 * 4, 12); // and its profit was not booked yet
    expect(account([T('A', 5, 5, 4)]).ret).toBeCloseTo(0.01, 12); // in and out within one bar still counts
  });

  test('drawdown and periods follow the order trades close in', () => {
    const a = account([T('A', 0, 30, 4), T('B', 1, 10, -2), T('C', 2, 20, -2)], LIVE_CAPS, (t) => (t <= 20 ? 'early' : 'late'));
    expect(a.dd).toBeCloseTo(0.01, 12);
    expect(a.by.early).toBeCloseTo(-0.01, 12);
    expect((1 + a.by.early) * (1 + a.by.late) - 1).toBeCloseTo(a.ret, 12);
  });

  test('entries in the same hour are tried in several orders, and the answer is the same every run', () => {
    const ts = Array.from({ length: 30 }, (_, i) => T(`C${i}`, 0, 10, i % 3 ? -1 : 4, 0.1)); // 20 of 30 fit
    const a = account(ts);
    expect(a.hi).toBeGreaterThan(a.lo);
    expect(a.ret).toBeGreaterThanOrEqual(a.lo); expect(a.ret).toBeLessThanOrEqual(a.hi);
    expect(account(ts)).toEqual(a);
  });
});
