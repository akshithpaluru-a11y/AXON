// The live bar refresh: after an internet drop or sleep it asks for enough bars to close the hole.
import { describe, expect, test } from 'bun:test';
import { barsToFetch } from '../server/analytics/bars';

const H = 3600_000, M = 60_000;
const t = Date.UTC(2026, 11, 16, 22, 0, 3); // 3s past the 22:00 boundary, as the loop runs

describe('barsToFetch', () => {
  test('a normal hourly refresh asks for 5', () => {
    expect(barsToFetch(t - 3 - 2 * H, '1h', t)).toBe(5); // last stored bar 20:00, the 21:00 bar just closed
  });
  test('after the 3.4h drop it still covers the hole (18:00 stored, 19:00 to 21:00 missing)', () => {
    const n = barsToFetch(Date.UTC(2026, 11, 16, 18), '1h', t);
    expect(n).toBeGreaterThanOrEqual(4);
    expect(n).toBe(5);
  });
  test('a 3h hole in 1m bars asks for all of it, not 5', () => {
    expect(barsToFetch(Date.UTC(2026, 11, 16, 18, 42), '1m', t)).toBe(199);
  });
  test('caps at 300 per request, and an empty store asks for 300', () => {
    expect(barsToFetch(t - 30 * 86_400_000, '1h', t)).toBe(300);
    expect(barsToFetch(undefined, '15m', t)).toBe(300);
    expect(barsToFetch(t - 3 - 2 * 15 * M, '15m', t)).toBe(5);
  });
});
