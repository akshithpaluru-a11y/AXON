// Half bets on buys outside the ten most traded coins. The live strategies buy breakouts, and those paid mostly in the few
// biggest coins. scripts/old-years-test.ts (Dec 22 2026) replayed the live rules on lists with no hindsight in them: at every
// moment the 40 coins people really traded most on Binance since 2018, dead ones included. Buys in the ten most traded made
// +0.26R, +0.19R and +0.42R a trade in 2018-20, 2020-24 and 2025-26; the rest made -0.05R, -0.04R and +0.10R. Giving coins
// each other's places at random almost never showed a gap that big (3, 9 and 53 times in 2,000).
//
// What it does to the account, at the bets the bot really places (adaptive.ts): more return per point of worst drop on all
// three lists and on AXON's own coins. It is mainly a smaller-drop rule. On AXON's coins in 2025-26 it made +36% instead of
// +40%, with a worst drop of 6.3% instead of 7.8%. How sure: the idea came from AXON's own lists, and ten and half were
// written down before the Binance lists were looked at. 2018-20 is new evidence; the later years share many trades with the
// lists it came from. Among smaller coins ranked only against each other there was no gap, so check it again if the coin list
// ever loses the giants. Skipping the other coins did better still on the Binance lists and slightly worse on AXON's coins,
// but that was only seen afterwards.
//
// Shorts are left alone: the live short did no better in the busiest coins. Operator trades are never resized. It only ever
// shrinks a bet, like adaptive.ts, whose result it multiplies.
//
// A coin's place is by dollars traded on Coinbase (close x volume of its hourly bars) over the 720 bars up to the last UTC
// midnight, as in the test, so it changes once a day. It uses the same bars as the market filter (market-gate.ts). While
// bars are still loading after a restart, or the history file can't be read, the last fuller list stands in for up to three
// days; with none, bets stay as they were.
import type { Candle } from '../../shared/types';
import type { Timeframe } from '../../shared/timeframes';
import { mergeCandles } from '../../shared/candles';
import { loadHistory } from './history';
import { getSetting, setSetting } from '../core/db';
import { log } from '../core/util';

export const VOLUME_TILT = { top: 10, bars: 720, elsewhere: 0.5, minCoins: 30, maxLagMs: 3 * 3_600_000, maxSpanMs: 36 * 86_400_000, lastKnownMs: 3 * 86_400_000 };
const H = 3_600_000, DAY = 24 * H, KEY = 'volume_places_last';

/** order: the measured coins, most dollars traded first, for the 30 days up to the midnight dayT. stale: an earlier list standing in. */
export interface Places { dayT: number; order: string[]; stale?: boolean }
type Load = (asset: string, tf: string, from: number) => Candle[];
type LiveBars = (asset: string, tf: Timeframe) => Candle[];

export function measurePlaces(dayT: number, coins: string[], liveBars: LiveBars, load: Load = (a, tf, from) => loadHistory(a, tf, from)): Places {
  const V = VOLUME_TILT, from = dayT - V.maxSpanMs, sums: [string, number][] = [];
  for (const a of coins) {
    const w = mergeCandles(load(a, '1h', from), liveBars(a, '1h').filter((c) => c.t >= from)).filter((c) => c.t <= dayT).slice(-V.bars);
    if (w.length < V.bars || dayT - w[w.length - 1].t > V.maxLagMs) continue;
    sums.push([a, w.reduce((s, c) => s + c.c * c.v, 0)]);
  }
  return { dayT, order: sums.sort((x, y) => y[1] - x[1]).map(([a]) => a) };
}

let cache: { key: string; at: number; v: Places | null } | null = null;
/** Measure afresh on the next call: once the hourly bars are deepened after boot, and in tests. */
export const forgetPlaces = () => { cache = null; };
/** The list for signals at time t (the last closed hourly bar), or null when nothing recent enough is known. */
export function places(t: number, coins: string[], liveBars: LiveBars, load?: Load): Places | null {
  const V = VOLUME_TILT, dayT = Math.floor((Math.floor(t / H) * H - H) / DAY) * DAY, key = `${dayT}|${coins.length}`;
  // anything but a complete list is measured again after 5 minutes
  if (cache?.key === key && ((cache.v && !cache.v.stale && cache.v.order.length === coins.length) || t - cache.at < 5 * 60_000)) return cache.v;
  let v: Places | null = null, last: Places | null = null;
  try { v = measurePlaces(dayT, coins, liveBars, load); } catch (e) { log('warn', 'volume-tilt', `could not rank coins by volume: ${(e as Error).message}`); }
  try { last = getSetting<Places | null>(KEY, null); } catch { /* database not open */ }
  if (last && (last.dayT > dayT || dayT - last.dayT > V.lastKnownMs)) last = null;
  // a list with fewer coins than the last one is a list still loading: a missing coin would look like one nobody trades
  if (last && (v?.order.length ?? 0) < last.order.length) v = last.dayT === dayT ? last : { ...last, stale: true };
  else if (v && v.order.length < Math.min(V.minCoins, coins.length)) v = null;
  else if (v) { try { setSetting(KEY, v); } catch { /* database not open */ } }
  cache = { key, at: t, v };
  return v;
}

/** The share of its usual bet an entry gets, and why when it is less than all of it. */
export function volumeTilt(asset: string, side: 'buy' | 'sell', p: Places | null): { mult: number; reason?: string } {
  if (side !== 'buy' || !p) return { mult: 1 };
  const i = p.order.indexOf(asset);
  if (i >= 0 && i < VOLUME_TILT.top) return { mult: 1 };
  return { mult: VOLUME_TILT.elsewhere, reason: `half bet: ${asset} ${i < 0 ? 'has no 30 days of trading on record yet' : `is number ${i + 1} of ${p.order.length} by dollars traded over 30 days`}, and buys outside the top ${VOLUME_TILT.top} have earned less` };
}
