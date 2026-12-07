// Candle service: chooses native venue candles where they exist, otherwise aggregates real finer candles
// (never interpolates), merges the live trade-built tail, and builds sub-minute candles from real trades.
import type { Candle, CandleMeta } from '../../shared/types';
import { aggregateTrades, mergeCandles, resample } from '../../shared/candles';
import { bucketStart, tfMs, SUB_MINUTE, type Timeframe } from '../../shared/timeframes';
import { instrumentById, VENUE_LABEL } from '../core/registry';
import { getDb } from '../core/db';
import { log, now } from '../core/util';
import { hub } from './hub';
import { healthRegistry } from './health';
import { cbCandles, cbRecentTrades, CB_NATIVE_GRANULARITY } from '../adapters/coinbase';
import { bnusCandles } from '../adapters/binanceus';
import { krakenCandles } from '../adapters/kraken';

interface Plan { sourceTf: Timeframe; method: 'native' | 'aggregated' }

/** Which real source candles to use for a requested timeframe on a venue. */
export function planFor(venue: string, tf: Timeframe): Plan | null {
  if (SUB_MINUTE.includes(tf)) return null;
  if (venue === 'binanceus') return { sourceTf: tf, method: 'native' };
  if (venue === 'coinbase') {
    if (CB_NATIVE_GRANULARITY[tf]) return { sourceTf: tf, method: 'native' };
    const from: Partial<Record<Timeframe, Timeframe>> = { '3m': '1m', '30m': '5m', '4h': '1h', '1w': '1d', '1M': '1d' };
    return from[tf] ? { sourceTf: from[tf]!, method: 'aggregated' } : null;
  }
  if (venue === 'kraken') {
    if (['1m', '5m', '15m', '30m', '1h', '4h', '1d', '1w'].includes(tf)) return { sourceTf: tf, method: 'native' };
    if (tf === '3m') return { sourceTf: '1m', method: 'aggregated' };
    if (tf === '1M') return { sourceTf: '1d', method: 'aggregated' };
  }
  return null;
}

async function fetchSource(instId: string, tf: Timeframe, start: number, end: number): Promise<Candle[]> {
  const inst = instrumentById.get(instId)!;
  if (inst.venue === 'coinbase') return cbCandles(inst.native, CB_NATIVE_GRANULARITY[tf]!, start, end);
  if (inst.venue === 'binanceus') {
    const out: Candle[][] = [];
    let e = end;
    const n = Math.ceil((end - start) / tfMs(tf));
    for (let fetched = 0; fetched < n && e > start; ) {
      const rows = await bnusCandles(inst.native, tf, e, Math.min(1000, n - fetched));
      if (!rows.length) break;
      out.unshift(rows);
      fetched += rows.length;
      e = rows[0].t;
    }
    return mergeCandles(...out).filter((c) => c.t >= start && c.t < end);
  }
  if (inst.venue === 'kraken') return (await krakenCandles(inst.asset, tf)).filter((c) => c.t >= start && c.t < end);
  throw new Error(`no candle source for ${instId}`);
}

const cache = new Map<string, { at: number; candles: Candle[] }>();
function cacheGet(key: string, ttl: number) { const c = cache.get(key); return c && now() - c.at < ttl ? c.candles : null; }
function cacheSet(key: string, candles: Candle[]) { cache.set(key, { at: now(), candles }); if (cache.size > 400) cache.delete(cache.keys().next().value!); }

export interface CandleResponse { meta: CandleMeta; candles: Candle[] }

const subMinuteBackfilled = new Set<string>();

export async function getCandles(instrumentId: string, tf: Timeframe, endArg?: number, limit = 500): Promise<CandleResponse> {
  const inst = instrumentById.get(instrumentId);
  if (!inst) throw new Error('unknown instrument');
  limit = Math.max(10, Math.min(1500, limit));
  const h = healthRegistry.get(inst.venue);
  const stale = !h || h.status() !== 'live';
  const nowMs = now();
  const end = Math.min(endArg ?? nowMs + 1, nowMs + 1);
  const meta: CandleMeta = {
    instrumentId, venue: inst.venue, tf, source: '', method: 'native', coverageFrom: null, asOf: nowMs, stale, notes: [],
  };

  if (SUB_MINUTE.includes(tf)) {
    if (inst.venue === 'coinbase' && !subMinuteBackfilled.has(instrumentId)) {
      subMinuteBackfilled.add(instrumentId);
      try {
        const trades = await cbRecentTrades(inst.native, 3);
        const liveFrom = hub.liveSince.get(instrumentId) ?? Infinity;
        const older = trades.filter((t) => t.ts < bucketStart('1s', liveFrom));
        hub.second(instrumentId).seed(aggregateTrades(older, '1s', nowMs));
      } catch (e) { log('warn', 'candles', `sub-minute backfill failed: ${(e as Error).message}`); }
    }
    const outages = h?.allOutages() ?? [];
    const candles = hub.subMinute(instrumentId, tf)
      .filter((c) => c.t < end)
      .map((c) => (outages.some((o) => o.from < c.t + tfMs(tf) && o.to > c.t) ? { ...c, gap: true } : c))
      .slice(-limit);
    meta.method = 'trades';
    meta.source = `${VENUE_LABEL[inst.venue]} trades aggregated into ${tf} UTC buckets`;
    meta.coverageFrom = hub.second(instrumentId).candles[0]?.t ?? null;
    meta.notes.push('Built from real timestamped trades. Seconds with no trades have no candle (not a feed gap).');
    meta.notes.push('History is limited to trades received or backfilled since AXON started.');
    return { meta, candles };
  }

  const plan = planFor(inst.venue, tf);
  if (!plan) throw new Error(`${tf} candles are not available for ${instrumentId}`);
  meta.method = plan.method;
  const srcMs = tfMs(plan.sourceTf);
  // fetch enough source candles to produce `limit` target candles
  const span = tf === '1M' ? limit * 31 * 86_400_000 : limit * tfMs(tf);
  // Coinbase listings start in 2015; never request decades of empty ranges.
  const start = Math.max(bucketStart(tf, end - span), Date.UTC(2015, 0, 1));
  const historical = end < nowMs - tfMs(tf) * 2;
  const key = `${instrumentId}|${tf}|${historical ? bucketStart(tf, end) : 'live'}|${limit}`;
  let candles = cacheGet(key, historical ? 3600_000 : 20_000);
  if (!candles) {
    let src = await fetchSource(instrumentId, plan.sourceTf, start, end);
    if (plan.method === 'aggregated') src = resample(src, tf, nowMs, true);
    candles = src;
    cacheSet(key, candles);
  }
  candles = candles.map((c) => ({ ...c }));
  // Overlay the live trade-built tail for the current bucket(s) when looking at the present.
  if (!historical && tfMs(tf) <= tfMs('4h')) {
    const tail = hub.minute(instrumentId).candles;
    if (tail.length) {
      const live = tf === '1m' ? tail : resample(tail, tf, nowMs, true);
      const lastComplete = [...candles].reverse().find((c) => c.complete)?.t ?? -Infinity;
      candles = mergeCandles(candles, live.filter((c) => c.t > lastComplete));
    }
  }
  candles = candles.filter((c) => c.t < end).slice(-limit);
  meta.coverageFrom = candles[0]?.t ?? null;
  meta.source = plan.method === 'native'
    ? `${VENUE_LABEL[inst.venue]} official ${tf} candles`
    : `${VENUE_LABEL[inst.venue]} official ${plan.sourceTf} candles aggregated to ${tf} (UTC-aligned)`;
  if (inst.venue === 'coinbase') meta.notes.push('Coinbase omits candles for intervals with no trades; missing bars are no-trade intervals.');
  if (inst.venue === 'kraken') meta.notes.push('Kraken REST OHLC is limited to the most recent 720 source candles.');
  if (!historical && tfMs(tf) <= tfMs('4h')) meta.notes.push('Current bucket updates from the live trade feed and is reconciled with official candles.');
  if (tfMs(tf) > tfMs('4h')) meta.notes.push('Current bucket high/low/close update live; its volume refreshes from the official candle every 60s.');
  void srcMs;
  return { meta, candles };
}

/** Seed live 1m stores from official candles so live aggregation starts from verified history. */
export async function seedMinuteStores(ids: string[]) {
  let ok = 0;
  for (const id of ids) {
    try {
      const end = now() + 1;
      const inst = instrumentById.get(id)!;
      const rows = inst.venue === 'kraken' ? (await krakenCandles(inst.asset, '1m')).slice(-300) : await fetchSource(id, '1m', end - 300 * 60_000, end);
      hub.minute(id).seed(rows);
      ok++;
    } catch (e) {
      log('warn', 'candles', `seed ${id}: ${(e as Error).message}`);
    }
  }
  return ok;
}

/** Reconcile recently closed live 1m buckets with official candles (deterministic correction). */
export async function reconcileMinutes(ids: string[]) {
  let corrected = 0;
  for (const id of ids) {
    try {
      const end = bucketStart('1m', now());
      const official = await fetchSource(id, '1m', end - 5 * 60_000, end);
      const b = hub.minute(id);
      for (const o of official) {
        const i = b.candles.findIndex((c) => c.t === o.t);
        if (i >= 0) {
          const c = b.candles[i];
          if (Math.abs(c.c - o.c) > 1e-12 || Math.abs(c.v - o.v) / Math.max(o.v, 1e-12) > 1e-6) corrected++;
          b.candles[i] = { ...c, o: o.o, h: o.h, l: o.l, c: o.c, v: o.v, complete: true };
        }
      }
    } catch { /* transient: next cycle retries */ }
  }
  return corrected;
}

/** Long-history 5m/1h candles for research, cached in SQLite. */
export async function historyForResearch(instrumentId: string, tf: Timeframe, days: number): Promise<Candle[]> {
  const db = getDb();
  const end = bucketStart(tf, now());
  const start = end - days * 86_400_000;
  const rows = db.query('SELECT t,o,h,l,c,v,q,bv,sv FROM candles_cache WHERE instrument=? AND tf=? AND t>=? AND t<? ORDER BY t').all(instrumentId, tf, start, end) as Candle[];
  const expected = Math.floor((end - start) / tfMs(tf));
  if (rows.length >= expected * 0.9 && rows.length && rows[rows.length - 1].t >= end - tfMs(tf) * 3) return rows.map((r) => ({ ...r, complete: true }));
  const fetchedFrom = rows.length ? rows[rows.length - 1].t + tfMs(tf) : start;
  const fresh = await fetchSource(instrumentId, tf, rows.length >= expected * 0.5 ? fetchedFrom : start, end);
  const ins = db.query('INSERT OR REPLACE INTO candles_cache (instrument, tf, t, o, h, l, c, v, q, bv, sv, src, fetched_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)');
  db.transaction(() => { for (const c of fresh) if (c.complete) ins.run(instrumentId, tf, c.t, c.o, c.h, c.l, c.c, c.v, c.q ?? null, c.bv ?? null, c.sv ?? null, instrumentById.get(instrumentId)!.venue, now()); })();
  return mergeCandles(rows, fresh.filter((c) => c.complete)).filter((c) => c.t >= start).map((c) => ({ ...c, complete: true }));
}
