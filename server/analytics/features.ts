// Point-in-time feature snapshots per asset. Every feature carries as-of time, source and quality.
// Computed deterministically from closed bars + live hub state; never from an LLM.
import { ema, rsi, atr, adx, zscore, lastFinite, sma } from '../../shared/indicators';
import { realizedVol, correlation, logReturns } from '../../shared/stats';
import { ASSET_IDS, primaryId, spotFor, perpFor } from '../core/registry';
import { hub } from '../market/hub';
import { depthWithin } from '../market/book';
import { perps, oiChange } from '../adapters/krakenfut';
import { bars } from './bars';
import { now } from '../core/util';

export interface Features {
  asset: string;
  asOf: number;
  price: number | null;
  priceSource: string;
  ret5m: number; ret1h: number; ret24h: number;
  rv1h: number; rv24h: number;           // annualized realized vol
  volZ5m: number;                         // z-score of last 5m volume vs prior 48 bars
  atr5m: number; atrPct5m: number; atrExpansion: number;
  rsi5m: number; rsi1h: number;
  ema20_5m: number; ema50_5m: number; ema50_1h: number; emaSlope1h: number;
  adx1h: number;
  high24h: number; low24h: number;
  spreadBps: number | null; depth50Usd: number | null; imbalance50: number | null; bookValid: boolean;
  tradeRate: number;                      // trades/sec on primary venue over last 60s
  venueDevBps: Record<string, number>;    // deviation of each venue mid/last from cross-venue median
  funding1h: number | null; fundingAnnualized: number | null; oiChange1h: number | null; perpBasis: number | null;
  coverage: { bars5m: number; bars1h: number };
  quality: 'ok' | 'degraded' | 'insufficient';
  issues: string[];
}

const last = (a: number[]) => (a.length ? a[a.length - 1] : NaN);
const ret = (c: number[], n: number) => (c.length > n && c[c.length - 1 - n] > 0 ? c[c.length - 1] / c[c.length - 1 - n] - 1 : NaN);

const MAX_QUOTE_BPS = 50;
/**
 * A venue's current price for comparing venues, or null when it has no fresh one. Without a live book it is the middle
 * of the ticker's bid and ask, never the last trade: Binance.US stamps its ticker with the time it was sent, and on a
 * quiet coin the last trade in it can be hours old. Until Dec 24 2026 that looked like the venues disagreeing and cost
 * signals 10 points (two shorts were skipped for it on Dec 22: UNI and AAVE, 55 against a threshold of 60). A ticker
 * quote wider than MAX_QUOTE_BPS says too little: its middle can be 25 bps (the penalty line) from a price inside it.
 */
export function venuePrice(id: string): number | null {
  const r = hub.ref(id);
  if (!r.ts || now() - r.ts >= 30_000) return null;
  if (r.source === 'book') return r.price;
  if (!r.bid || !r.ask || r.ask < r.bid) return null;
  const mid = (r.bid + r.ask) / 2;
  return ((r.ask - r.bid) / mid) * 1e4 <= MAX_QUOTE_BPS ? mid : null;
}

export function computeFeatures(asset: string): Features {
  const issues: string[] = [];
  const b5 = bars(asset, '5m'), b1h = bars(asset, '1h');
  const c5 = b5.map((b) => b.c), c1h = b1h.map((b) => b.c);
  const ref = hub.ref(primaryId(asset));
  if (ref.price === null) issues.push('no live price');
  else if (ref.ts && now() - ref.ts > 15_000) issues.push('stale live price');
  if (b5.length < 60) issues.push(`only ${b5.length} closed 5m bars`);
  if (b1h.length < 60) issues.push(`only ${b1h.length} closed 1h bars`);

  const vol5 = b5.map((b) => b.v);
  const a5 = atr(b5.map((b) => b.h), b5.map((b) => b.l), c5, 14);
  const a5slow = sma(a5.map((x) => (Number.isFinite(x) ? x : NaN)), 48);
  const e50h = ema(c1h, 50);
  const book = hub.books.get(primaryId(asset));
  const bookValid = !!book?.valid && now() - (book?.ts ?? 0) < 10_000;
  const d = bookValid && book ? depthWithin(book, 50) : null;
  if (!bookValid) issues.push('order book invalid or stale');

  // trade rate on primary venue
  const tape = hub.tape(primaryId(asset)).since(now() - 60_000);

  // cross-venue deviation (USD spot only; stale venues excluded, see venuePrice)
  const prices: Record<string, number> = {};
  for (const v of ['coinbase', 'kraken', 'binanceus'] as const) {
    const inst = spotFor(asset, v);
    if (!inst) continue;
    const p = venuePrice(inst.id);
    if (p) prices[v] = p;
  }
  const vals = Object.values(prices).sort((a, b) => a - b);
  const med = vals.length ? vals[Math.floor((vals.length - 1) / 2)] : NaN;
  const venueDevBps: Record<string, number> = {};
  if (vals.length >= 2) for (const [v, p] of Object.entries(prices)) venueDevBps[v] = ((p - med) / med) * 1e4;

  const perp = perpFor(asset);
  const ps = perp ? perps.get(perp.id) : undefined;
  const fresh = ps && now() - ps.ts < 60_000;

  const ad = adx(b1h.map((b) => b.h), b1h.map((b) => b.l), c1h, 14).adx;
  const last24 = b1h.slice(-24);
  const quality = issues.some((i) => i.startsWith('only') || i === 'no live price') ? 'insufficient' : issues.length ? 'degraded' : 'ok';
  return {
    asset, asOf: now(), price: ref.price, priceSource: `coinbase ${ref.source}`,
    ret5m: ret(c5, 1), ret1h: ret(c1h, 1), ret24h: ret(c1h, 24),
    rv1h: realizedVol(c5.slice(-13), 300_000), rv24h: realizedVol(c5.slice(-289), 300_000),
    volZ5m: last(zscore(vol5, 48)),
    atr5m: lastFinite(a5), atrPct5m: lastFinite(a5) / (last(c5) || NaN), atrExpansion: lastFinite(a5) / lastFinite(a5slow),
    rsi5m: last(rsi(c5, 14)), rsi1h: last(rsi(c1h, 14)),
    ema20_5m: last(ema(c5, 20)), ema50_5m: last(ema(c5, 50)), ema50_1h: last(e50h),
    emaSlope1h: e50h.length > 6 ? (last(e50h) - e50h[e50h.length - 7]) / e50h[e50h.length - 7] : NaN,
    adx1h: last(ad),
    high24h: last24.length ? Math.max(...last24.map((b) => b.h)) : NaN,
    low24h: last24.length ? Math.min(...last24.map((b) => b.l)) : NaN,
    spreadBps: bookValid && book ? ((book.asks[0].p - book.bids[0].p) / ((book.asks[0].p + book.bids[0].p) / 2)) * 1e4 : null,
    depth50Usd: d ? d.bid + d.ask : null, imbalance50: d ? d.imbalance : null, bookValid,
    tradeRate: tape.length / 60,
    venueDevBps,
    funding1h: fresh ? ps!.fundingRelHourly : null,
    fundingAnnualized: fresh ? ps!.fundingRelHourly * 24 * 365 : null,
    oiChange1h: perp ? oiChange(perp.id, 60) : null,
    perpBasis: fresh ? ps!.basis : null,
    coverage: { bars5m: b5.length, bars1h: b1h.length },
    quality, issues,
  };
}

let cache: { at: number; map: Map<string, Features> } = { at: 0, map: new Map() };
export function allFeatures(maxAgeMs = 5000): Map<string, Features> {
  if (now() - cache.at > maxAgeMs) {
    const m = new Map<string, Features>();
    for (const a of ASSET_IDS) m.set(a, computeFeatures(a));
    cache = { at: now(), map: m };
  }
  return cache.map;
}

/** Pairwise correlation of 1h log returns over the last `n` hours. */
export function correlationMatrix(assets = ASSET_IDS, n = 72) {
  const rets = new Map(assets.map((a) => [a, logReturns(bars(a, '1h').slice(-(n + 1)).map((b) => b.c))]));
  const out: Record<string, Record<string, number>> = {};
  for (const a of assets) { out[a] = {}; for (const b of assets) out[a][b] = a === b ? 1 : correlation(rets.get(a)!, rets.get(b)!); }
  return out;
}
