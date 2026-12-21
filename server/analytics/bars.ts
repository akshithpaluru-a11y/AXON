// Closed official bars per asset for decision-making. Agents and strategies only ever see COMPLETED bars
// fetched from the venue (no repainting, no look-ahead). Reference venue: Coinbase Exchange USD spot.
import type { Candle } from '../../shared/types';
import { bucketStart, tfMs, type Timeframe } from '../../shared/timeframes';
import { mergeCandles } from '../../shared/candles';
import { ASSET_IDS, primaryId } from '../core/registry';
import { cbCandles, CB_NATIVE_GRANULARITY } from '../adapters/coinbase';
import { log, now, sleep } from '../core/util';
import { Bus } from '../core/util';

export const BAR_TFS: Timeframe[] = ['1m', '5m', '15m', '1h'];
const store = new Map<string, Candle[]>(); // key asset|tf
export const barBus = new Bus<{ close: { asset: string; tf: Timeframe; bar: Candle } }>();
export const barStats = { fetches: 0, failures: 0, lastCycle: 0 };

const key = (a: string, tf: Timeframe) => `${a}|${tf}`;
/** Bars kept per series. 1h keeps 1300 so the market filter's 50-day average (1200 hourly closes, market-gate.ts) can be
 *  measured from memory alone: on Dec 17 data/history.db went missing and the filter, which read it, quietly opened. */
export const HOURLY_DEPTH = 1250;
export const barCap = (tf: Timeframe) => (tf === '1h' ? 1300 : 1000);
export function bars(asset: string, tf: Timeframe): Candle[] { return store.get(key(asset, tf)) ?? []; }
export function lastBarAge(asset: string, tf: Timeframe) {
  const b = bars(asset, tf).at(-1);
  return b ? now() - (b.t + tfMs(tf)) : null;
}

/** Where closed candles come from: Coinbase by default; tests pass a stub so they never touch the network. */
export type CandleFetcher = (asset: string, tf: Timeframe, start: number, end: number) => Promise<Candle[]>;
const coinbaseFetcher: CandleFetcher = (asset, tf, start, end) => cbCandles(primaryId(asset).split(':')[1], CB_NATIVE_GRANULARITY[tf]!, start, end);

async function fetchClosed(asset: string, tf: Timeframe, n: number, t = now(), get: CandleFetcher = coinbaseFetcher): Promise<Candle[]> {
  const end = bucketStart(tf, t); // exclude the in-progress bucket
  barStats.fetches++;
  const rows = await get(asset, tf, end - n * tfMs(tf), end);
  return rows.filter((c) => c.t + tfMs(tf) <= t).map((c) => ({ ...c, complete: true }));
}

export async function seedBars(assets = ASSET_IDS) {
  let ok = 0;
  for (const tf of BAR_TFS) {
    for (const a of assets) {
      try { store.set(key(a, tf), await fetchClosed(a, tf, 300)); ok++; }
      catch (e) { barStats.failures++; log('warn', 'bars', `seed ${a} ${tf}: ${(e as Error).message}`); }
    }
  }
  return ok;
}

/** After boot, deepen each coin's hourly series to HOURLY_DEPTH bars (5 requests a coin, about 35 s for 40 coins at the
 *  Coinbase rate limit). Run in the background so boot is no slower; bars already in memory win any overlap. */
export async function deepenHourly(assets = ASSET_IDS) {
  let ok = 0;
  for (const a of assets) {
    try {
      const deep = await fetchClosed(a, '1h', HOURLY_DEPTH);
      store.set(key(a, '1h'), mergeCandles(deep, bars(a, '1h')).slice(-barCap('1h')));
      ok++;
    } catch (e) { barStats.failures++; log('warn', 'bars', `deepen ${a} 1h: ${(e as Error).message}`); }
  }
  log(ok === assets.length ? 'info' : 'warn', 'bars', `hourly bars deepened to ${HOURLY_DEPTH} for ${ok}/${assets.length} coins`);
  return ok;
}

/** How many closed bars to ask for so a refresh also fills a hole left by an outage or sleep: at least 5, up to the
 *  300 Coinbase returns per request. A fixed 5 left a 1h hole after a 3.4h internet drop on 2026-12-16 (filled only
 *  because the server happened to restart), and the 168-bar breakout window would have read across it. */
export function barsToFetch(lastT: number | undefined, tf: Timeframe, t: number): number {
  if (lastT == null) return 300;
  const missing = Math.ceil((bucketStart(tf, t) - lastT) / tfMs(tf));
  return Math.min(300, Math.max(5, missing + 1));
}

/** Start of the newest bar that should have closed by time t. */
const dueBarT = (tf: Timeframe, t: number) => bucketStart(tf, t) - tfMs(tf);

/**
 * One pass of the bar loop at time t (just after a minute boundary). A series is refreshed on its own timeframe's
 * boundary, and also as a catch-up whenever the bar that should have closed by now is missing: the fetch at its close
 * failed, or the venue had not published it yet. Before this, a 1h bar missed during an outage waited for the next
 * hour and never got its own close event (Dec 17, 22:00 UTC: all 40 coins), so strategies that fire on a first cross
 * lost that signal. The late bar gets its close event when the catch-up lands; route() then applies the late-signal
 * rule (late-signal.ts). Each bar gets at most one close event, and each series at most one catch-up a minute.
 */
export function barRefresher(assets = ASSET_IDS, get: CandleFetcher = coinbaseFetcher) {
  const emitted = new Map<string, number>(); // series -> newest bar given a close event
  const tried = new Map<string, number>();   // series -> tick time of the last fetch
  // bars already in memory (the boot seed) were never "closed" by this loop; the boot catch-up in trading-agents.ts
  // evaluates the newest one if it is fresh, so they get no event here
  for (const tf of BAR_TFS) for (const a of assets) {
    const last = bars(a, tf).at(-1)?.t;
    if (last !== undefined) emitted.set(key(a, tf), last);
  }
  return async function tick(t: number) {
    const boundary = bucketStart('1m', t);
    let ok = 0, failed = 0, skipped = 0;
    const minute = bucketStart('1m', t);
    const caught = new Map<Timeframe, number>();
    for (const tf of BAR_TFS) {
      const onBoundary = bucketStart(tf, boundary) === boundary;
      for (const a of assets) {
        const k = key(a, tf);
        const lastT = bars(a, tf).at(-1)?.t;
        if (!onBoundary) {
          // compared by minute, not raw time: ticks land a few ms early or late, and a 59,999 ms gap must still count
          if ((lastT ?? -Infinity) >= dueBarT(tf, t) || minute - (tried.get(k) ?? -Infinity) < 60_000) continue;
          // every fetch so far this minute failed (1m runs first and is always due): the network is likely down, so
          // skip catch-ups rather than spend a minute on doomed retries; they run again next minute
          if (failed > 0 && ok === 0) { skipped++; continue; }
        }
        tried.set(k, minute);
        try {
          const fresh = await fetchClosed(a, tf, barsToFetch(lastT, tf, t), t, get);
          ok++;
          const merged = mergeCandles(bars(a, tf), fresh).slice(-barCap(tf));
          store.set(k, merged);
          // one close event per refresh for the newest closed bar: a backfill after a gap or sleep brings many
          // bars at once, and strategies evaluate the trailing window, so earlier bars need no event
          const newest = merged.at(-1);
          if (newest && newest.t > (emitted.get(k) ?? -Infinity)) {
            emitted.set(k, newest.t);
            if (!onBoundary) caught.set(tf, (caught.get(tf) ?? 0) + 1);
            barBus.emit('close', { asset: a, tf, bar: newest });
          }
        } catch (e) {
          failed++;
          barStats.failures++;
          // a failed catch-up is retried next minute; only the boundary fetch is worth a warning
          log(onBoundary ? 'warn' : 'debug', 'bars', `${a} ${tf}${onBoundary ? '' : ' catch-up'}: ${(e as Error).message}`);
        }
      }
    }
    if (caught.size) log('info', 'bars', `late bars caught up after a missed close: ${[...caught].map(([tf, n]) => `${n} x ${tf}`).join(', ')}`);
    if (skipped) log('debug', 'bars', `${skipped} catch-up fetch(es) put off a minute: every fetch this minute failed`);
    barStats.lastCycle = now();
  };
}

/** Every minute (+3s for venue finalization) run one refresh pass; see barRefresher. */
export function startBarLoop(assets = ASSET_IDS) {
  let stopped = false;
  const tick = barRefresher(assets);
  const loop = async () => {
    while (!stopped) {
      const n = now();
      const next = bucketStart('1m', n) + 60_000 + 3_000;
      await sleep(Math.max(500, next - n));
      if (stopped) break;
      try { await tick(now()); } catch (e) { log('error', 'bars', `refresh pass: ${(e as Error).message}`); }
    }
  };
  void loop();
  return () => { stopped = true; };
}
