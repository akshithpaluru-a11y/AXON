import { describe, expect, test } from 'bun:test';
import { signalTiming, lateGraceMs, LATE_GRACE_MAX_MS, LATE_MAX_DRIFT_R } from '../server/trading/late-signal';

const H = 3_600_000;
const MIN = 60_000;
// Dec 11 LTC breakout: the 17:00 UTC bar closed at 18:00 with close 40.208, stop 37.942 (R = 2.266).
const ltc = {
  barTime: Date.UTC(2026, 11, 11, 17), barMs: H, ttlMs: 90_000,
  sigRef: 40.208, stop: 37.94215139868638, priceAgeMs: 400, maxQuoteAgeMs: 5000,
};
const close = ltc.barTime + H;

describe('late signals', () => {
  test('grace is a quarter bar, capped at 15 minutes', () => {
    expect(lateGraceMs(H)).toBe(15 * MIN);
    expect(lateGraceMs(4 * H)).toBe(LATE_GRACE_MAX_MS);
    expect(lateGraceMs(15 * MIN)).toBe(3.75 * MIN);
    expect(lateGraceMs(5 * MIN)).toBe(75_000);
  });

  test('on time: routes exactly as before, whatever the price', () => {
    expect(signalTiming({ ...ltc, now: close + 30_000, price: 99 })).toEqual({ ok: true, late: false });
    expect(signalTiming({ ...ltc, now: close + 90_000, price: null, priceAgeMs: null })).toEqual({ ok: true, late: false });
  });

  test('the Dec 11 LTC case: 5 minutes late at nearly the same price is now taken', () => {
    const r = signalTiming({ ...ltc, now: close + 5 * MIN + 1_863, price: 40.3 });
    expect(r.ok && r.late).toBe(true);
    if (r.ok && r.late) {
      expect(r.driftR).toBeCloseTo(0.092 / 2.266, 3);
      expect(r.detail).toContain('5.0 min after its close');
    }
  });

  test('late and the price ran away: refused (either direction)', () => {
    const up = signalTiming({ ...ltc, now: close + 5 * MIN, price: 40.208 + 0.3 * 2.266 });
    expect(up.ok).toBe(false);
    if (!up.ok) expect(up.reason).toContain(`limit ${LATE_MAX_DRIFT_R}R`);
    expect(signalTiming({ ...ltc, now: close + 5 * MIN, price: 40.208 - 0.3 * 2.266 }).ok).toBe(false);
    expect(signalTiming({ ...ltc, now: close + 5 * MIN, price: 40.208 + 0.24 * 2.266 }).ok).toBe(true);
  });

  test('past the grace window: refused even at the same price', () => {
    const r = signalTiming({ ...ltc, now: close + 15 * MIN + 1, price: 40.208 });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.reason).toContain('only within 15.0 min');
    // 5m bars: a quarter bar (75 s) is inside the normal 90 s window, so nothing changes for them
    expect(signalTiming({ ...ltc, barMs: 5 * MIN, now: ltc.barTime + 5 * MIN + 85_000, price: 40.208 })).toEqual({ ok: true, late: false });
    expect(signalTiming({ ...ltc, barMs: 5 * MIN, now: ltc.barTime + 5 * MIN + 100_000, price: 40.208 }).ok).toBe(false);
    // 15m bars: late signals up to 3.75 min
    expect(signalTiming({ ...ltc, barMs: 15 * MIN, now: ltc.barTime + 15 * MIN + 3 * MIN, price: 40.208 }).ok).toBe(true);
  });

  test('late with no fresh price to check: refused', () => {
    expect(signalTiming({ ...ltc, now: close + 3 * MIN, price: null }).ok).toBe(false);
    expect(signalTiming({ ...ltc, now: close + 3 * MIN, price: 40.2, priceAgeMs: 60_000 }).ok).toBe(false);
    expect(signalTiming({ ...ltc, now: close + 3 * MIN, price: 40.2, priceAgeMs: null }).ok).toBe(false);
    expect(signalTiming({ ...ltc, now: close + 3 * MIN, price: 40.2, stop: 40.208 }).ok).toBe(false);
  });
});
