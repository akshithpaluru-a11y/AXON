// Market breadth gate. The two live strategies buy upside breaks on hourly bars, and they lose money when the market as
// a whole is falling. scripts/market-filter-test.ts (Dec 15 2026) replayed both over two years of every traded coin:
// buying only while at least 30% of the coins close above their 50-day average lifted the average trade from +0.12R to
// +0.25R (the trades it skipped averaged -0.11R), in both halves of the history. With the live
// limits on open positions and exposure it took the two-year return from +18% to +51% and the worst drawdown from 17% to
// 15% (re-run Dec 22; the figures first noted here ignored the exposure limits). The cost: it is slow to switch back on
// after a fall, so it misses the first part of a rebound. Older years back it only weakly: on lists of the 40 most traded
// coins of the day (scripts/old-years-test.ts, Dec 22) the buys it holds back did worse than the others by 0.07R a trade in
// 2018-20, 0.03R in 2020-24 and 0.37R in 2025-26, and on AXON's own coins in 2020-24 there was no difference. It stays
// because on AXON's own coins the account's worst drop was smaller with it in both 2020-24 and 2025-26.
//
// Breadth is measured as in that test: each coin's last hourly close against the average of its last 1,200 hourly
// closes (50 days), on the long history (data/history.db) topped up with the bars in memory. Since Dec 17 the memory
// alone holds 1,250 hourly bars a coin (bars.ts), so the gate no longer needs the file: it went missing that night and
// the gate sat open for hours. Operator trades are never gated.
//
// A reading counts as full when at least 90% of the coins could be measured. Until one can be taken, the last full reading
// stands in for up to 24 hours: breadth moves slowly, and until Dec 21 every restart left the gate open for the minute or
// so it took to deepen the hourly bars, so a long signal at that hour's close went through a closed gate. The reading is
// taken every hour (server/index.ts) and kept in the settings table, so it survives the restart. Since Dec 24 2026 a partial
// reading no longer speaks for the market: coins are fetched one after another, so after an outage the first signals saw
// only the first few. Coins already in count with their newest close, the others as they stood at the last full reading.
// Replaying the live strategies' 10,290 signals of the last two years after outages of 4, 8 and 20 hours, signals that came
// with 10 to 35 coins in were gated wrongly 1.2%, 2.0% and 2.4% of the time that way, against 4.0% on the coins in so far
// and 2.9%, 4.7% and 8.7% on the last full reading alone. With no full reading that recent, a partial one of 10 coins or
// more is used; with fewer the gate stays open, says so on the BOT page, and logs a warning each hour.
//
// Shorts follow the opposite rule since Dec 22 2026: strategies open new ones only while FEWER than 30% of the coins are
// above their average. scripts/short-filter-test.ts replayed the one live short (failed_breakout_1h) over the same two
// years: it broke even overall, but lost 0.09R a trade in healthy markets (7 of 8 quarters, both halves) and made 0.10R
// in weak ones, though much of that gain came from a few crash days. The split was noticed after looking at
// results, so it is a lead with a natural cutoff, not proof. It is about this strategy, not shorts in general: of the
// three other hourly shorts, only mean_reversion_bb_short_1h did better in weak markets; the other two did worse there.
// With the pause the whole account made about +95% in the replay of those two years against +51% with the shorts always on,
// at full bets, and about +40% at the bets it really places (adaptive.ts). In 2020-24 the held-back shorts also did worse on
// AXON's coins, but not on the wider list (scripts/old-years-test.ts). At any time
// strategies therefore open longs or shorts, not both, unless breadth is unknown (then neither is gated, as before).
import type { Candle } from '../../shared/types';
import type { Timeframe } from '../../shared/timeframes';
import { mergeCandles } from '../../shared/candles';
import { loadHistory } from './history';
import { log } from '../core/util';
import { getSetting, setSetting } from '../core/db';

export const MARKET_GATE = {
  minAbove50: 0.3,
  smaBars: 50 * 24,
  minCoins: 10,
  /** a coin whose newest bar is older than this (its bar for the hour hasn't been fetched yet) uses the one before */
  maxBarLagMs: 3 * 3_600_000,
  /** the 1,200 bars must fit in this span: a stale history file plus a short bar store would leave a hole */
  maxSpanMs: 60 * 86_400_000,
  /** a reading is full when at least this share of the coins could be measured */
  fullFrac: 0.9,
  /** how long the last full reading stands in when a new one can't be taken */
  lastKnownMs: 24 * 3_600_000,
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
  /** every coin measured; missing on readings saved before Dec 24 2026 */
  all?: string[];
  /** whether strategies may open new longs; new shorts are allowed when they may not, or when breadth is unknown (gateEntry) */
  open: boolean;
  reason: string;
  /** set when the last full reading (for the hourly bar opening at asOf) stands in for the coins that couldn't be measured */
  asOf?: number;
}

/** Where the last full reading is kept. The default is the settings table, so a restart doesn't lose it. */
export interface BreadthMemory { get(): Breadth | null; set(b: Breadth): void }
const MEMORY_KEY = 'market_breadth_last';
let lastGood: Breadth | null = null;
export const settingsMemory: BreadthMemory = {
  get: () => {
    if (lastGood) return lastGood;
    try { lastGood = getSetting<Breadth | null>(MEMORY_KEY, null); } catch { /* database not open */ }
    return lastGood;
  },
  set: (b) => {
    const prev = lastGood;
    lastGood = b;
    if (prev?.barT === b.barT && prev?.above50 === b.above50 && prev?.n === b.n) return; // written once an hour, not on every call
    try { setSetting(MEMORY_KEY, { barT: b.barT, above50: b.above50, n: b.n, up: b.up, all: b.all, open: b.open, reason: b.reason }); } catch { /* database not open */ }
  },
};
export const noMemory: BreadthMemory = { get: () => null, set: () => {} };
/** Tests only: forget the in-process copy, as a restart does (the settings table keeps its copy). */
export function resetBreadthMemory() { lastGood = null; }

/** Whether enough of the `total` coins were measured to speak for the market. */
export const isFull = (b: Breadth, total: number) => b.above50 != null && b.n >= MARKET_GATE.fullFrac * total;

/** The last full reading, if it is recent enough, standing in for the coins a partial one is missing. */
export function standIn(v: Breadth, last: Breadth | null, coins: string[]): Breadth | null {
  const total = coins.length;
  if (isFull(v, total) || !last || last.above50 == null) return null;
  const age = v.barT - last.barT;
  if (age < 0 || age > MARKET_GATE.lastKnownMs) return null;
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  const at = new Date(last.barT + H).toISOString().slice(11, 16);
  const now = new Set(v.all ?? []), then = (last.all ?? coins).filter((a) => coins.includes(a) && !now.has(a));
  const all = [...now, ...then], up = [...v.up, ...last.up.filter((a) => then.includes(a))], above50 = all.length ? up.length / all.length : last.above50;
  // open is decided against today's threshold, not copied: the stored reading may predate a change to it
  return { ...v, above50, n: all.length, up, all, open: above50 >= MARKET_GATE.minAbove50, asOf: last.barT,
    reason: `${pct(above50)} of ${all.length} coins above their 50-day average (needs ${pct(MARKET_GATE.minAbove50)}) at the last full reading, the ${at} UTC close: only ${v.n} of ${total} coins have 50 days of hourly bars right now${v.n ? ', and those count with their newest close' : ''}` };
}

type Load = (asset: string, tf: string, from: number) => Candle[];
type LiveBars = (asset: string, tf: Timeframe) => Candle[];
const historyLoad: Load = (a, tf, from) => loadHistory(a, tf, from);

/** Breadth as of the hourly bar opening at barT. */
export function measureBreadth(barT: number, coins: string[], liveBars: LiveBars, load: Load = historyLoad): Breadth {
  const G = MARKET_GATE, N = G.smaBars;
  const from = barT - (N + 72) * H;
  const up: string[] = [], all: string[] = [];
  for (const a of coins) {
    const b = mergeCandles(load(a, '1h', from), liveBars(a, '1h').filter((c) => c.t >= from)).filter((c) => c.t <= barT);
    if (b.length < N) continue;
    const w = b.slice(-N);
    const last = w[N - 1];
    if (barT - last.t > G.maxBarLagMs || last.t - w[0].t > G.maxSpanMs) continue;
    all.push(a);
    if (last.c > w.reduce((s, c) => s + c.c, 0) / N) up.push(a);
  }
  const n = all.length;
  if (n < G.minCoins) {
    return { barT, above50: null, n, up, all, open: true, reason: `market breadth unknown: only ${n} of ${coins.length} coins have 50 days of hourly bars, so the gate is open` };
  }
  const above50 = up.length / n;
  const open = above50 >= G.minAbove50;
  const pct = (x: number) => `${Math.round(x * 100)}%`;
  return { barT, above50, n, up, all, open, reason: `${pct(above50)} of ${n} coins above their 50-day average (needs ${pct(G.minAbove50)})` };
}

let cache: { key: string; v: Breadth; at: number } | null = null;
let warnedAt = 0;
/**
 * Breadth for the last closed hourly bar at time t. Cached for the hour, but measured again as more coins' bars for
 * that hour arrive: the bar loop fetches coins one after another, so the first signal of an hour can come before the
 * last coin's bar is in.
 */
export function marketBreadth(t: number, coins: string[], liveBars: LiveBars, load: Load = historyLoad, memory: BreadthMemory = settingsMemory): Breadth {
  const barT = Math.floor(t / H) * H - H;
  const have = coins.filter((a) => liveBars(a, '1h').at(-1)?.t === barT).length;
  const key = `${barT}|${have}|${coins.length}`;
  // anything but a full reading (the last one standing in included) is measured again after 5 min: the hourly bars are
  // deepened in the background after boot
  const provisional = cache && (cache.v.asOf != null || !isFull(cache.v, coins.length));
  if (cache?.key === key && !(provisional && t - cache.at >= 5 * 60_000)) return cache.v;
  const measured = measureBreadth(barT, coins, liveBars, load);
  if (isFull(measured, coins.length)) memory.set(measured);
  const v = standIn(measured, memory.get(), coins) ?? measured;
  cache = { key, v, at: t };
  if (!isFull(measured, coins.length) && t - warnedAt >= H) {
    warnedAt = t;
    log('warn', 'market-gate', v.asOf != null ? `market breadth can't be measured yet, so the last full reading stands in: ${v.reason}`
      : measured.above50 == null ? measured.reason : `only ${measured.n} of ${coins.length} coins measured, and no full reading from the last ${MARKET_GATE.lastKnownMs / H} hours: ${measured.reason}`);
  }
  return v;
}
/** Measure afresh on the next call. Called once the hourly bars are deepened after boot, so an unknown result from
 *  the first seconds after a restart does not keep the gate open for its 5 minutes. */
export function forgetBreadth() { cache = null; }

/** May a strategy open this trade? Longs need a healthy market, shorts a weak one; an unknown one holds back neither. */
export function gateEntry(direction: 'long' | 'short', b: Breadth): { ok: boolean; reason: string } {
  const short = direction === 'short';
  const ok = b.above50 == null || (short ? !b.open : b.open);
  const reason = short ? b.reason.replace(/\(needs (\d+%)\)/, '(shorts need under $1)') : b.reason;
  return { ok, reason: ok ? reason : `market_breadth: ${reason}` };
}
