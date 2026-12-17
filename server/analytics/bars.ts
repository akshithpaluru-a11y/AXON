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

async function fetchClosed(asset: string, tf: Timeframe, n: number): Promise<Candle[]> {
  const end = bucketStart(tf, now()); // exclude the in-progress bucket
  barStats.fetches++;
  const rows = await cbCandles(primaryId(asset).split(':')[1], CB_NATIVE_GRANULARITY[tf]!, end - n * tfMs(tf), end);
  return rows.filter((c) => c.t + tfMs(tf) <= now()).map((c) => ({ ...c, complete: true }));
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

/** On each bucket boundary (+3s for venue finalization) fetch the newly closed bar(s) and emit `close`. */
export function startBarLoop(assets = ASSET_IDS) {
  let stopped = false;
  const tick = async () => {
    while (!stopped) {
      const n = now();
      const next = bucketStart('1m', n) + 60_000 + 3_000;
      await sleep(Math.max(500, next - n));
      const boundary = bucketStart('1m', now());
      const due = BAR_TFS.filter((tf) => bucketStart(tf, boundary) === boundary);
      for (const tf of due) {
        for (const a of assets) {
          try {
            const prev = bars(a, tf);
            const fresh = await fetchClosed(a, tf, barsToFetch(prev.at(-1)?.t, tf, now()));
            const lastT = prev.at(-1)?.t ?? -Infinity;
            const merged = mergeCandles(prev, fresh).slice(-barCap(tf));
            store.set(key(a, tf), merged);
            // one close event per refresh for the newest closed bar: a backfill after a gap or sleep brings many
            // bars at once, and strategies evaluate the trailing window, so earlier bars need no event
            const newest = merged.at(-1);
            if (newest && newest.t > lastT) barBus.emit('close', { asset: a, tf, bar: newest });
          } catch (e) {
            barStats.failures++;
            log('warn', 'bars', `${a} ${tf}: ${(e as Error).message}`);
          }
        }
      }
      barStats.lastCycle = now();
    }
  };
  void tick();
  return () => { stopped = true; };
}
