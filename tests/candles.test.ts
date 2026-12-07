// Candle construction from trades and resampling: dedupe, out-of-order input, no-trade gaps, outages, UTC buckets.
import { describe, expect, test } from 'bun:test';
import { aggregateTrades, resample } from '../shared/candles';
import { bucketStart } from '../shared/timeframes';
import type { Candle, Trade } from '../shared/types';

const T0 = Date.UTC(2026, 0, 5, 10, 0, 0); // Monday 10:00 UTC
const tr = (id: string, s: number, price: number, size = 1, side: 'buy' | 'sell' = 'buy'): Trade =>
  ({ instrumentId: 'x:BTC-USD', id, ts: T0 + s * 1000, price, size, side } as Trade);

describe('aggregateTrades', () => {
  test('out-of-order trades produce the same OHLC as sorted input', () => {
    const ts = [tr('1', 1, 100), tr('2', 10, 105), tr('3', 20, 95), tr('4', 50, 101)];
    const a = aggregateTrades(ts, '1m', T0 + 120_000);
    const b = aggregateTrades([ts[2], ts[0], ts[3], ts[1]], '1m', T0 + 120_000);
    expect(b).toEqual(a);
    expect(a).toHaveLength(1);
    expect(a[0]).toMatchObject({ t: T0, o: 100, h: 105, l: 95, c: 101, v: 4, n: 4, complete: true });
  });
  test('duplicate trade ids are counted once', () => {
    const c = aggregateTrades([tr('1', 1, 100, 2), tr('1', 1, 100, 2), tr('2', 2, 101, 1)], '1m', T0 + 120_000);
    expect(c[0].v).toBe(3);
    expect(c[0].n).toBe(2);
  });
  test('no-trade intervals produce no candle (no interpolation)', () => {
    const c = aggregateTrades([tr('1', 5, 100), tr('2', 185, 102)], '1m', T0 + 600_000);
    expect(c.map((x) => (x.t - T0) / 60_000)).toEqual([0, 3]);
  });
  test('malformed trades are excluded, not coerced', () => {
    const c = aggregateTrades([tr('1', 1, 100), tr('2', 2, NaN), tr('3', 3, -5), tr('4', 4, 101)], '1m', T0 + 120_000);
    expect(c[0]).toMatchObject({ l: 100, h: 101, n: 2 });
  });
  test('forming bucket is incomplete; outage-overlapping bucket is flagged gap', () => {
    const c = aggregateTrades([tr('1', 1, 100), tr('2', 61, 100)], '1m', T0 + 90_000, [{ from: T0 + 10_000, to: T0 + 20_000 }]);
    expect(c[0].gap).toBe(true);
    expect(c[0].complete).toBe(true);
    expect(c[1].complete).toBe(false);
    expect(c[1].gap).toBeUndefined();
  });
  test('aggressor volumes split buy / sell', () => {
    const c = aggregateTrades([tr('1', 1, 100, 2, 'buy'), tr('2', 2, 100, 3, 'sell')], '1m', T0 + 120_000);
    expect(c[0]).toMatchObject({ bv: 2, sv: 3 });
  });
});

describe('resample', () => {
  const m = (i: number, o: number, h: number, l: number, c: number, v = 1): Candle => ({ t: T0 + i * 60_000, o, h, l, c, v });
  test('1m -> 5m keeps first open, extreme high/low, last close, summed volume', () => {
    const src = [m(0, 10, 12, 9, 11), m(1, 11, 15, 10, 14), m(2, 14, 14, 8, 9), m(3, 9, 10, 9, 10), m(4, 10, 11, 10, 11)];
    const out = resample(src, '5m', T0 + 600_000);
    expect(out).toHaveLength(1);
    expect(out[0]).toMatchObject({ t: T0, o: 10, h: 15, l: 8, c: 11, v: 5 });
  });
  test('leading partial bucket is dropped rather than shown as complete', () => {
    const src = [m(2, 10, 11, 9, 10), m(3, 10, 11, 9, 10), m(5, 10, 12, 9, 11)];
    const out = resample(src, '5m', T0 + 900_000);
    expect(out.map((x) => x.t)).toEqual([T0 + 300_000]);
  });
});

describe('UTC bucket alignment', () => {
  test('weeks start Monday 00:00 UTC; months start on the 1st', () => {
    const wed = Date.UTC(2026, 0, 7, 15);
    expect(new Date(bucketStart('1w', wed)).toISOString()).toBe('2026-01-05T00:00:00.000Z');
    expect(new Date(bucketStart('1M', wed)).toISOString()).toBe('2026-01-01T00:00:00.000Z');
    expect(new Date(bucketStart('4h', wed)).toISOString()).toBe('2026-01-07T12:00:00.000Z');
  });
});
