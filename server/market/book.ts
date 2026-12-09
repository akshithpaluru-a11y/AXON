// L2 order book maintenance with integrity checks (crossed-book detection, Kraken CRC32 checksum).
import type { BookLevel, BookSnapshot } from '../../shared/types';

/** One side of a book: size by price, plus the prices kept sorted with the BEST level LAST. Venue books hold thousands
 *  of levels and are read several times a second per instrument; most changes land near the top, so keeping the order
 *  as updates arrive moves few elements, and reading the best level or the top N needs no scan or sort. */
class BookSide {
  readonly sizes = new Map<number, number>();
  private keys: number[] = [];   // ascending; bids store the price, asks store −price, so the best level is always last
  constructor(private readonly isBid: boolean) {}
  private key(p: number) { return this.isBid ? p : -p; }
  private price(k: number) { return this.isBid ? k : -k; }
  private lowerBound(k: number) {
    let lo = 0, hi = this.keys.length;
    while (lo < hi) { const m = (lo + hi) >>> 1; if (this.keys[m] < k) lo = m + 1; else hi = m; }
    return lo;
  }
  get size() { return this.sizes.size; }
  set(p: number, s: number) {
    if (s <= 0) {
      if (this.sizes.delete(p)) this.keys.splice(this.lowerBound(this.key(p)), 1);
      return;
    }
    if (!this.sizes.has(p)) { const k = this.key(p); this.keys.splice(this.lowerBound(k), 0, k); }
    this.sizes.set(p, s);
  }
  load(levels: [number, number][]) {
    this.sizes.clear();
    for (const [p, s] of levels) if (s > 0) this.sizes.set(p, s);
    this.keys = [...this.sizes.keys()].map((p) => this.key(p)).sort((a, b) => a - b);
  }
  best(): number | undefined { return this.keys.length ? this.price(this.keys[this.keys.length - 1]) : undefined; }
  top(n: number): BookLevel[] {
    const out: BookLevel[] = [];
    for (let i = this.keys.length - 1; i >= 0 && out.length < n; i--) { const p = this.price(this.keys[i]); out.push({ p, s: this.sizes.get(p)! }); }
    return out;
  }
  truncate(depth: number) {
    if (this.keys.length <= depth) return;
    for (const k of this.keys.splice(0, this.keys.length - depth)) this.sizes.delete(this.price(k));
  }
}

export class L2Book {
  private b = new BookSide(true);
  private a = new BookSide(false);
  ts = 0;
  valid = false;
  reason: string | undefined = 'awaiting snapshot';
  updates = 0;
  constructor(public instrumentId: string, public depth = 50) {}

  /** Read-only views of the levels by price. */
  get bids(): ReadonlyMap<number, number> { return this.b.sizes; }
  get asks(): ReadonlyMap<number, number> { return this.a.sizes; }

  snapshot(bids: [number, number][], asks: [number, number][], ts: number) {
    this.b.load(bids); this.a.load(asks);
    this.ts = ts;
    this.valid = true;
    this.reason = undefined;
  }

  update(side: 'bid' | 'ask', price: number, size: number, ts: number) {
    (side === 'bid' ? this.b : this.a).set(price, size);
    this.ts = Math.max(this.ts, ts);
    this.updates++;
  }

  /** Keep only the best `depth` levels each side (required for venues whose checksum covers a truncated book). */
  truncate(depth = this.depth) { this.b.truncate(depth); this.a.truncate(depth); }

  /** Best `n` levels each side, best first. */
  top(n = this.depth): { bids: BookLevel[]; asks: BookLevel[] } {
    return { bids: this.b.top(n), asks: this.a.top(n) };
  }

  /** Detect crossed/locked or empty books. Returns false (and invalidates) if the book cannot be trusted. */
  check(): boolean {
    if (!this.valid) return false;
    const bid = this.b.best(), ask = this.a.best();
    if (bid === undefined || ask === undefined) { this.invalidate('empty side'); return false; }
    if (bid >= ask) { this.invalidate(`crossed book ${bid} >= ${ask}`); return false; }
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
