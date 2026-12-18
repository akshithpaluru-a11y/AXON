// Market breadth gate. The two live strategies buy upside breaks on hourly bars, and they lose money when the market as
// a whole is falling. scripts/market-filter-test.ts (Dec 15 2026) replayed both over two years of every traded coin:
// buying only while at least 30% of the coins close above their 50-day average lifted the average trade from +0.12R to
// +0.25R (the trades it skipped averaged -0.11R), in both halves of the history. With the live cap of 20 open positions
// it took the two-year return from +52% to +84% and the worst drawdown from 22% to 19%. The cost: it is slow to switch
// back on after a fall, so it misses the first part of a rebound.
//
// Breadth is measured as in that test: each coin's last hourly close against the average of its last 1,200 hourly
// closes (50 days), on the long history (data/history.db) topped up with the bars in memory. Since Dec 17 the memory
// alone holds 1,250 hourly bars a coin (bars.ts), so the gate no longer needs the file: it went missing that night and
// the gate sat open for hours. It gates new long entries from strategies only; shorts and operator trades are not
// gated. When breadth can't be measured (fewer than 10 coins with 50 days of bars, say in the first minute after boot)
// the gate stays open, says so on the BOT page, and logs a warning each hour: the bot then runs as before.
import type { Candle } from '../../shared/types';
import type { Timeframe } from '../../shared/timeframes';
import { mergeCandles } from '../../shared/candles';
import { loadHistory } from './history';
import { log } from '../core/util';

export const MARKET_GATE = {
  minAbove50: 0.3,
  smaBars: 50 * 24,
  minCoins: 10,
  /** a coin whose newest bar is older than this (its bar for the hour hasn't been fetched yet) uses the one before */
  maxBarLagMs: 3 * 3_600_000,
  /** the 1,200 bars must fit in this span: a stale history file plus a short bar store would leave a hole */
  maxSpanMs: 60 * 86_400_000,
};
const H = 3_600_000;

export interface Breadth {
  /** open time of the hourly bar it describes (the last one closed) */
  barT: number;
  /** share of the measured coins closing above their 50-day average; null when too few could be measured */
  above50: number | null;
  /** coins measured, and the ones above */
  n: number;
  up: string[];
  /** whether strategies may open new longs */
  open: boolean;
  reason: string;
}

type Load = (asset: string, tf: string, from: number) => Candle[];
type LiveBars = (asset: string, tf: Timeframe) => Candle[];
const historyLoad: Load = (a, tf, from) => loadHistory(a, tf, from);

/** Breadth as of the hourly bar opening at barT. */
export function measureBreadth(barT: number, coins: string[], liveBars: LiveBars, load: Load = historyLoad): Breadth {
  const G = MARKET_GATE, N = G.smaBars;
  const from = barT - (N + 72) * H;
  let n = 0; const up: string[] = [];
  for (const a of coins) {
    const b = mergeCandles(load(a, '1h', from), liveBars(a, '1h').filter((c) => c.t >= from)).filter((c) => c.t <= barT);
    if (b.length < N) continue;
    const w = b.slice(-N);
    const last = w[N - 1];
    if (barT - last.t > G.maxBarLagMs || last.t - w[0].t > G.maxSpanMs) continue;
    n++;
    if (last.c > w.reduce((s, c) => s + c.c, 0) / N) up.push(a);
  }
  if (n < G.minCoins) {
    return { barT, above50: null, n, up, open: true, reason: `market breadth unknown: only ${n} of ${coins.length} coins have 50 days of hourly bars, so the gate is open` };
  }
  const above50 = up.length / n;
  const open = above50 >= G.minAbove50;
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  return { barT, above50, n, up, open, reason: `${pct(above50)} of ${n} coins above their 50-day average (needs ${pct(G.minAbove50)})` };
}

let cache: { key: string; v: Breadth; at: number } | null = null;
let warnedAt = 0;
/**
 * Breadth for the last closed hourly bar at time t. Cached for the hour, but measured again as more coins' bars for
 * that hour arrive: the bar loop fetches coins one after another, so the first signal of an hour can come before the
 * last coin's bar is in.
 */
export function marketBreadth(t: number, coins: string[], liveBars: LiveBars, load: Load = historyLoad): Breadth {
  const barT = Math.floor(t / H) * H - H;
  const have = coins.filter((a) => liveBars(a, '1h').at(-1)?.t === barT).length;
  const key = `${barT}|${have}|${coins.length}`;
  // an unknown result is measured again after 5 min: the hourly bars are deepened in the background after boot
  if (cache?.key === key && !(cache.v.above50 == null && t - cache.at >= 5 * 60_000)) return cache.v;
  const v = measureBreadth(barT, coins, liveBars, load);
  cache = { key, v, at: t };
  if (v.above50 == null && t - warnedAt >= H) { warnedAt = t; log('warn', 'market-gate', v.reason); }
  return v;
}
/** Measure afresh on the next call. Called once the hourly bars are deepened after boot, so an unknown result from
 *  the first seconds after a restart does not keep the gate open for its 5 minutes. */
export function forgetBreadth() { cache = null; }

/** May a strategy open this trade? Only longs are gated. */
export function gateEntry(direction: 'long' | 'short', b: Breadth): { ok: boolean; reason: string } {
  if (direction === 'short') return { ok: true, reason: 'shorts are not gated' };
  return b.open ? { ok: true, reason: b.reason } : { ok: false, reason: `market_breadth: ${b.reason}` };
}
