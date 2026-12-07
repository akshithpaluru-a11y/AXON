// Timeframe definitions and UTC bucket alignment. Shared by server and web.

export type Timeframe =
  | '1s' | '5s' | '15s' | '30s'
  | '1m' | '3m' | '5m' | '15m' | '30m' | '1h' | '4h'
  | '1d' | '1w' | '1M';

export const TIMEFRAMES: Timeframe[] = ['1s', '5s', '15s', '30s', '1m', '3m', '5m', '15m', '30m', '1h', '4h', '1d', '1w', '1M'];
export const SUB_MINUTE: Timeframe[] = ['1s', '5s', '15s', '30s'];

const S = 1000, M = 60 * S, H = 60 * M, D = 24 * H;
const FIXED: Record<Exclude<Timeframe, '1M'>, number> = {
  '1s': S, '5s': 5 * S, '15s': 15 * S, '30s': 30 * S,
  '1m': M, '3m': 3 * M, '5m': 5 * M, '15m': 15 * M, '30m': 30 * M, '1h': H, '4h': 4 * H,
  '1d': D, '1w': 7 * D,
};

export function isTimeframe(x: unknown): x is Timeframe {
  return typeof x === 'string' && (TIMEFRAMES as string[]).includes(x);
}

/** Nominal duration in ms (1M = 30 days, only for spacing estimates, never for bucketing). */
export function tfMs(tf: Timeframe): number {
  return tf === '1M' ? 30 * D : FIXED[tf];
}

// 1970-01-01 was a Thursday; weeks start Monday 00:00 UTC (exchange convention).
const WEEK_OFFSET = 4 * D;

/** Start of the UTC bucket containing t (ms). */
export function bucketStart(tf: Timeframe, t: number): number {
  if (tf === '1M') {
    const d = new Date(t);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), 1);
  }
  if (tf === '1w') return Math.floor((t - WEEK_OFFSET) / FIXED['1w']) * FIXED['1w'] + WEEK_OFFSET;
  const ms = FIXED[tf];
  return Math.floor(t / ms) * ms;
}

/** Start of the bucket after the one starting at `start`. */
export function nextBucket(tf: Timeframe, start: number): number {
  if (tf === '1M') {
    const d = new Date(start);
    return Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1);
  }
  return start + FIXED[tf];
}
