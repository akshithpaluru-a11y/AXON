// L2 order book maintenance with integrity checks (crossed-book detection, Kraken CRC32 checksum).
import type { BookLevel, BookSnapshot } from '../../shared/types';

export class L2Book {
  bids = new Map<number, number>();
  asks = new Map<number, number>();
  ts = 0;
  valid = false;
  reason: string | undefined = 'awaiting snapshot';
  updates = 0;
  constructor(public instrumentId: string, public depth = 50) {}

  snapshot(bids: [number, number][], asks: [number, number][], ts: number) {
    this.bids.clear(); this.asks.clear();
    for (const [p, s] of bids) if (s > 0) this.bids.set(p, s);
    for (const [p, s] of asks) if (s > 0) this.asks.set(p, s);
    this.ts = ts;
    this.valid = true;
    this.reason = undefined;
  }

  update(side: 'bid' | 'ask', price: number, size: number, ts: number) {
    const m = side === 'bid' ? this.bids : this.asks;
    if (size <= 0) m.delete(price); else m.set(price, size);
    this.ts = Math.max(this.ts, ts);
    this.updates++;
  }

  /** Keep only the best `depth` levels each side (required for venues whose checksum covers a truncated book). */
  truncate(depth = this.depth) {
    const trim = (m: Map<number, number>, desc: boolean) => {
      if (m.size <= depth) return;
      const keys = [...m.keys()].sort((a, b) => (desc ? b - a : a - b));
      for (const k of keys.slice(depth)) m.delete(k);
    };
    trim(this.bids, true); trim(this.asks, false);
  }

  top(n = this.depth): { bids: BookLevel[]; asks: BookLevel[] } {
    const bids = [...this.bids.entries()].sort((a, b) => b[0] - a[0]).slice(0, n).map(([p, s]) => ({ p, s }));
    const asks = [...this.asks.entries()].sort((a, b) => a[0] - b[0]).slice(0, n).map(([p, s]) => ({ p, s }));
    return { bids, asks };
  }

  /** Detect crossed/locked or empty books. Returns false (and invalidates) if the book cannot be trusted. */
  check(): boolean {
    if (!this.valid) return false;
    const { bids, asks } = this.top(1);
    if (!bids.length || !asks.length) { this.invalidate('empty side'); return false; }
    if (bids[0].p >= asks[0].p) { this.invalidate(`crossed book ${bids[0].p} >= ${asks[0].p}`); return false; }
    return true;
  }

  invalidate(reason: string) { this.valid = false; this.reason = reason; }

  snap(n = this.depth): BookSnapshot {
    const { bids, asks } = this.top(n);
    return { instrumentId: this.instrumentId, bids, asks, ts: this.ts, valid: this.valid, reason: this.reason };
  }
}

/** Kraken WS v2 book checksum: CRC32 of top-10 asks then top-10 bids, price+qty with '.' and leading zeros removed. */
export function krakenChecksum(book: L2Book, pricePrecision: number, qtyPrecision: number): number {
  const fmt = (x: number, d: number) => x.toFixed(d).replace('.', '').replace(/^0+/, '');
  const { bids, asks } = book.top(10);
  let s = '';
  for (const l of asks) s += fmt(l.p, pricePrecision) + fmt(l.s, qtyPrecision);
  for (const l of bids) s += fmt(l.p, pricePrecision) + fmt(l.s, qtyPrecision);
  return Bun.hash.crc32(s) >>> 0;
}

/** Walk the book to estimate the average fill price of a marketable order. */
export function walkBook(levels: BookLevel[], qty: number): { avg: number; filled: number; worst: number; levels: number } | null {
  let rem = qty, cost = 0, worst = NaN, n = 0;
  for (const l of levels) {
    if (rem <= 0) break;
    const take = Math.min(rem, l.s);
    cost += take * l.p; rem -= take; worst = l.p; n++;
  }
  const filled = qty - rem;
  if (filled <= 0) return null;
  return { avg: cost / filled, filled, worst, levels: n };
}

/** Sum of quote notional within `bps` of mid on each side. */
export function depthWithin(b: BookSnapshot, bps: number) {
  if (!b.bids.length || !b.asks.length) return { bid: 0, ask: 0, imbalance: NaN };
  const mid = (b.bids[0].p + b.asks[0].p) / 2;
  const lo = mid * (1 - bps / 1e4), hi = mid * (1 + bps / 1e4);
  const bid = b.bids.filter((l) => l.p >= lo).reduce((s, l) => s + l.p * l.s, 0);
  const ask = b.asks.filter((l) => l.p <= hi).reduce((s, l) => s + l.p * l.s, 0);
  return { bid, ask, imbalance: bid + ask > 0 ? (bid - ask) / (bid + ask) : NaN };
}
