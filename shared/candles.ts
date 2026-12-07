// Candle construction from real trades and resampling of real candles. No interpolation, no fabricated bars:
// a bucket with no trades produces no candle (a "no-trade interval"), and buckets overlapping a known
// feed outage are flagged `gap` instead of being filled.
import type { Candle, Trade } from './types';
import { bucketStart, nextBucket, type Timeframe } from './timeframes';

/** Deterministic trade ordering: event time, then numeric trade id when available. */
export function compareTrades(a: Pick<Trade, 'ts' | 'id'>, b: Pick<Trade, 'ts' | 'id'>): number {
  if (a.ts !== b.ts) return a.ts - b.ts;
  const na = Number(a.id), nb = Number(b.id);
  if (Number.isFinite(na) && Number.isFinite(nb)) return na - nb;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export interface Outage { from: number; to: number }

/** Aggregate trades into fixed UTC buckets. Trades need not be sorted; duplicates (same id) are dropped. */
export function aggregateTrades(trades: Trade[], tf: Timeframe, now = Date.now(), outages: Outage[] = []): Candle[] {
  const seen = new Set<string>();
  const sorted = trades.filter((t) => (seen.has(t.id) ? false : (seen.add(t.id), true))).sort(compareTrades);
  const out: Candle[] = [];
  let cur: Candle | null = null;
  for (const t of sorted) {
    if (!(t.price > 0) || !(t.size >= 0)) continue; // malformed: excluded, never coerced
    const b = bucketStart(tf, t.ts);
    if (!cur || cur.t !== b) {
      cur = { t: b, o: t.price, h: t.price, l: t.price, c: t.price, v: 0, q: 0, n: 0, bv: 0, sv: 0, uv: 0 };
      out.push(cur);
    }
    applyTrade(cur, t);
  }
  for (const c of out) {
    c.complete = nextBucket(tf, c.t) <= now;
    if (outages.some((o) => o.from < nextBucket(tf, c.t) && o.to > c.t)) c.gap = true;
  }
  return out;
}

export function applyTrade(c: Candle, t: Pick<Trade, 'price' | 'size' | 'side'>) {
  c.h = Math.max(c.h, t.price);
  c.l = Math.min(c.l, t.price);
  c.c = t.price;
  c.v += t.size;
  c.q = (c.q ?? 0) + t.size * t.price;
  c.n = (c.n ?? 0) + 1;
  if (t.side === 'buy') c.bv = (c.bv ?? 0) + t.size;
  else if (t.side === 'sell') c.sv = (c.sv ?? 0) + t.size;
  else c.uv = (c.uv ?? 0) + t.size;
}

/**
 * Resample real candles into a coarser timeframe. A leading bucket whose source coverage starts after the
 * bucket start is partial and is dropped rather than presented as a complete candle.
 */
export function resample(src: Candle[], tf: Timeframe, now = Date.now(), dropLeadingPartial = true): Candle[] {
  const sorted = [...src].sort((a, b) => a.t - b.t);
  const groups: Candle[][] = [];
  for (const c of sorted) {
    const b = bucketStart(tf, c.t);
    const g = groups[groups.length - 1];
    if (g && bucketStart(tf, g[0].t) === b) g.push(c); else groups.push([c]);
  }
  if (dropLeadingPartial && groups.length && groups[0][0].t !== bucketStart(tf, groups[0][0].t)) groups.shift();
  return groups.map((g) => {
    const out: Candle = { t: bucketStart(tf, g[0].t), o: g[0].o, h: -Infinity, l: Infinity, c: g[g.length - 1].c, v: 0 };
    const hasQ = g.every((c) => c.q !== undefined), hasN = g.every((c) => c.n !== undefined), hasSide = g.every((c) => c.bv !== undefined && c.sv !== undefined);
    if (hasQ) out.q = 0;
    if (hasN) out.n = 0;
    if (hasSide) { out.bv = 0; out.sv = 0; }
    for (const c of g) {
      out.h = Math.max(out.h, c.h); out.l = Math.min(out.l, c.l); out.v += c.v;
      if (hasQ) out.q! += c.q!;
      if (hasN) out.n! += c.n!;
      if (hasSide) { out.bv! += c.bv!; out.sv! += c.sv!; }
      if (c.gap) out.gap = true;
    }
    out.complete = nextBucket(tf, out.t) <= now;
    return out;
  });
}

/** Merge candle arrays by bucket time; later arrays win for the same bucket. Result sorted ascending. */
export function mergeCandles(...arrays: Candle[][]): Candle[] {
  const m = new Map<number, Candle>();
  for (const a of arrays) for (const c of a) m.set(c.t, c);
  return [...m.values()].sort((a, b) => a.t - b.t);
}

/**
 * Incremental trade -> candle builder for live streams. Keeps the last `keep` buckets mutable so
 * late (out-of-order) trades are applied to the correct historical bucket deterministically.
 */
export class LiveCandleBuilder {
  candles: Candle[] = [];
  private ids = new Set<string>();
  private idQueue: string[] = [];
  private span = new Map<number, { ft: number; lt: number }>(); // first/last trade time per mutable bucket
  lateCorrections = 0;
  duplicates = 0;
  constructor(public tf: Timeframe, private maxCandles = 5000, private keep = 50) {}

  /** Seed with candles from an official source (older history). Trades then extend the tail. */
  seed(candles: Candle[]) {
    this.candles = mergeCandles(this.candles, candles).slice(-this.maxCandles);
  }

  /** Returns the bucket that changed, or null if the trade was a duplicate or older than the mutable window. */
  add(t: Trade): Candle | null {
    if (this.ids.has(t.id)) { this.duplicates++; return null; }
    if (!(t.price > 0) || !(t.size >= 0)) return null;
    this.ids.add(t.id);
    this.idQueue.push(t.id);
    if (this.idQueue.length > 50_000) this.ids.delete(this.idQueue.shift()!);
    const b = bucketStart(this.tf, t.ts);
    const lastC = this.candles[this.candles.length - 1];
    if (!lastC || b > lastC.t) {
      if (lastC) lastC.complete = true;
      const c: Candle = { t: b, o: t.price, h: t.price, l: t.price, c: t.price, v: 0, q: 0, n: 0, bv: 0, sv: 0, uv: 0, complete: false };
      applyTrade(c, t);
      this.span.set(b, { ft: t.ts, lt: t.ts });
      this.candles.push(c);
      if (this.candles.length > this.maxCandles) this.candles.splice(0, this.candles.length - this.maxCandles);
      this.pruneSpans();
      return c;
    }
    const start = Math.max(0, this.candles.length - this.keep);
    for (let i = this.candles.length - 1; i >= start; i--) {
      const c = this.candles[i];
      if (c.t === b) {
        const sp = this.span.get(b);
        const isLate = i < this.candles.length - 1 || (sp && t.ts < sp.lt);
        const prevClose = c.c;
        applyTrade(c, t); // sets close to t.price; corrected below if the trade is not the latest by time
        if (sp) {
          if (t.ts < sp.ft) { c.o = t.price; sp.ft = t.ts; }
          if (t.ts >= sp.lt) sp.lt = t.ts; else c.c = prevClose;
        } else {
          // bucket seeded from an official candle: we cannot order this trade against unseen trades,
          // so open/close keep the official values and only range/volume are extended.
          c.c = prevClose;
          if (i === this.candles.length - 1) c.c = t.price;
          this.span.set(b, { ft: t.ts, lt: t.ts });
        }
        if (isLate) this.lateCorrections++;
        return c;
      }
      if (c.t < b) {
        const c2: Candle = { t: b, o: t.price, h: t.price, l: t.price, c: t.price, v: 0, q: 0, n: 0, bv: 0, sv: 0, uv: 0, complete: true };
        applyTrade(c2, t);
        this.span.set(b, { ft: t.ts, lt: t.ts });
        this.candles.splice(i + 1, 0, c2);
        this.lateCorrections++;
        return c2;
      }
    }
    return null;
  }

  private pruneSpans() {
    if (this.span.size <= this.keep * 2) return;
    const minT = this.candles[Math.max(0, this.candles.length - this.keep)].t;
    for (const k of this.span.keys()) if (k < minT) this.span.delete(k);
  }
}
