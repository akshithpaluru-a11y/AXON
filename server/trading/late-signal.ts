// Late signals. A strategy's signal is normally routed within signalTtlMs (90 s) of its bar's close. When the bar
// itself reaches AXON late, because a feed or the internet connection was down at the close, the signal is still
// taken if it arrives within a short grace window AND the price has not moved far from where the strategy saw it.
// The risk gate still runs in full afterwards (fresh book, spread, sizing on the real stop distance).
//
// Why: Dec 11, 10:00 PST, LTC broke above its one-week high (score 80) during a six-hour internet outage. The bar
// arrived 5 minutes after its close and the trade was dropped as expired, though the price had barely moved.

/** The most a late signal may trail its bar's close, whatever the timeframe. */
export const LATE_GRACE_MAX_MS = 15 * 60_000;
/** ...and no more than this fraction of one bar (1h: 15 min, 15m: 3.75 min, 5m: 75 s). */
export const LATE_GRACE_BAR_FRAC = 0.25;
/** How far the price may have moved from the signal's price, in units of the signal's stop distance (R). */
export const LATE_MAX_DRIFT_R = 0.25;

export function lateGraceMs(barMs: number) {
  return Math.min(LATE_GRACE_MAX_MS, barMs * LATE_GRACE_BAR_FRAC);
}

export type SignalTiming =
  | { ok: true; late: false }
  | { ok: true; late: true; lateMs: number; driftR: number; detail: string }
  | { ok: false; reason: string };

const dur = (ms: number) => (ms < 120_000 ? `${Math.round(ms / 1000)}s` : `${(ms / 60_000).toFixed(1)} min`);

/**
 * May this signal still be routed? On time: yes, as before. Late: only within the grace window, only with a fresh
 * price to compare against, and only if that price is within LATE_MAX_DRIFT_R of the signal's price.
 */
export function signalTiming(a: {
  now: number; barTime: number; barMs: number; ttlMs: number;
  sigRef: number; stop: number;
  price: number | null; priceAgeMs: number | null; maxQuoteAgeMs: number;
}): SignalTiming {
  const close = a.barTime + a.barMs;
  if (a.now <= close + a.ttlMs) return { ok: true, late: false };
  const lateMs = a.now - close;
  const grace = lateGraceMs(a.barMs);
  if (lateMs > grace) return { ok: false, reason: `signal ${dur(lateMs)} after its bar closed; late signals are taken only within ${dur(grace)}` };
  if (a.price === null || !(a.price > 0) || a.priceAgeMs === null || !(a.priceAgeMs <= a.maxQuoteAgeMs)) {
    return { ok: false, reason: `signal ${dur(lateMs)} late and there is no fresh price to check it against` };
  }
  const r = Math.abs(a.sigRef - a.stop);
  if (!(r > 0)) return { ok: false, reason: `signal ${dur(lateMs)} late and has no stop distance to measure drift against` };
  const driftR = Math.abs(a.price - a.sigRef) / r;
  if (driftR > LATE_MAX_DRIFT_R) {
    return { ok: false, reason: `signal ${dur(lateMs)} late and the price moved ${driftR.toFixed(2)}R from the signal (limit ${LATE_MAX_DRIFT_R}R)` };
  }
  return {
    ok: true, late: true, lateMs, driftR,
    detail: `late signal: bar arrived ${dur(lateMs)} after its close; price ${+a.price.toPrecision(6)} is ${driftR.toFixed(2)}R from the signal's ${+a.sigRef.toPrecision(6)} (limit ${LATE_MAX_DRIFT_R}R)`,
  };
}
