// In-memory market state: tickers, books, trade tape, live candles. Adapters write here; analytics,
// agents, the paper engine and the UI read from here. Every value carries its source and timestamp.
import type { BookSnapshot, Candle, IntelItem, Ticker, Trade } from '../../shared/types';
import { LiveCandleBuilder, resample } from '../../shared/candles';
import type { Timeframe } from '../../shared/timeframes';
import { Bus, now, uid, fmtUsd } from '../core/util';
import { instrumentById } from '../core/registry';
import { healthRegistry } from './health';

export interface HubEvents extends Record<string, unknown> {
  trade: Trade;
  ticker: Ticker;
  book: BookSnapshot;
  candle1m: { instrumentId: string; candle: Candle; closed: Candle | null };
  intel: IntelItem;
}

/** Bounded per-instrument ring buffer of raw trades for tape, footprint and sub-minute candles. */
export class TradeTape {
  buf: Trade[] = [];
  constructor(private cap: number) {}
  push(t: Trade) { this.buf.push(t); if (this.buf.length > this.cap * 1.1) this.buf.splice(0, this.buf.length - this.cap); }
  since(ts: number) { let lo = 0, hi = this.buf.length; while (lo < hi) { const m = (lo + hi) >> 1; if (this.buf[m].ts < ts) lo = m + 1; else hi = m; } return this.buf.slice(lo); }
  get first() { return this.buf[0]?.ts ?? null; }
}

const LARGE_TRADE_USD: Record<string, number> = { BTC: 250_000, ETH: 150_000 };
const largeThreshold = (asset: string) => LARGE_TRADE_USD[asset] ?? 50_000;

class MarketHub {
  bus = new Bus<HubEvents>();
  tickers = new Map<string, Ticker>();
  books = new Map<string, BookSnapshot>();
  tapes = new Map<string, TradeTape>();
  min1 = new Map<string, LiveCandleBuilder>();
  sec1 = new Map<string, LiveCandleBuilder>();
  /** When AXON began receiving live trades for an instrument (sub-minute coverage start). */
  liveSince = new Map<string, number>();
  intel: IntelItem[] = [];
  liquidations: { ts: number; instrumentId: string; asset: string; side: string; size: number; price: number; usd: number }[] = [];
  startedAt = now();

  tape(id: string) {
    let t = this.tapes.get(id);
    if (!t) { const a = instrumentById.get(id)?.asset; t = new TradeTape(a === 'BTC' || a === 'ETH' ? 60_000 : 25_000); this.tapes.set(id, t); }
    return t;
  }
  minute(id: string) {
    let b = this.min1.get(id);
    if (!b) { b = new LiveCandleBuilder('1m', 3000, 30); this.min1.set(id, b); }
    return b;
  }
  second(id: string) {
    let b = this.sec1.get(id);
    if (!b) { b = new LiveCandleBuilder('1s', 4 * 3600, 120); this.sec1.set(id, b); }
    return b;
  }

  onTrade(t: Trade) {
    const inst = instrumentById.get(t.instrumentId);
    if (!inst) return;
    if (!this.liveSince.has(t.instrumentId)) this.liveSince.set(t.instrumentId, t.ts);
    const m = this.minute(t.instrumentId);
    const before = m.candles[m.candles.length - 1];
    const changed = m.add(t);
    if (!changed) return; // duplicate
    this.second(t.instrumentId).add(t);
    this.tape(t.instrumentId).push(t);
    const tk = this.tickers.get(t.instrumentId);
    if (tk && t.ts >= tk.ts) { tk.last = t.price; tk.ts = t.ts; }
    const closed = before && changed !== before && before.t < changed.t ? before : null;
    this.bus.emit('trade', t);
    this.bus.emit('candle1m', { instrumentId: t.instrumentId, candle: changed, closed });
    const usd = t.price * t.size;
    if (t.liquidation) {
      this.liquidations.push({ ts: t.ts, instrumentId: t.instrumentId, asset: inst.asset, side: t.side, size: t.size, price: t.price, usd });
      if (this.liquidations.length > 5000) this.liquidations.shift();
      if (usd >= 10_000) this.pushIntel({
        type: 'liquidation', severity: usd >= 250_000 ? 'warn' : 'notice', assets: [inst.asset], source: 'Kraken Futures trade feed', kind: 'observed',
        title: `${inst.native} liquidation ${fmtUsd(usd)} @ ${t.price}`,
        body: `Forced-liquidation trade reported by venue (aggressor ${t.side}). Observed event, not an estimate.`,
        meta: { instrumentId: t.instrumentId, usd, price: t.price, side: t.side },
      });
    } else if (usd >= largeThreshold(inst.asset) && inst.type === 'spot') {
      this.pushIntel({
        type: 'large_trade', severity: usd >= largeThreshold(inst.asset) * 4 ? 'warn' : 'info', assets: [inst.asset], source: `${inst.venue} trades`, kind: 'observed',
        title: `${inst.native} ${t.side === 'unknown' ? '' : t.side.toUpperCase() + ' '}${fmtUsd(usd)} print @ ${t.price}`,
        body: `Single executed trade of ${t.size} ${inst.base} on ${inst.venue}. Aggressor: ${t.side}.`,
        meta: { instrumentId: t.instrumentId, usd, price: t.price, side: t.side },
      });
    }
  }

  onTicker(tk: Ticker) {
    const prev = this.tickers.get(tk.instrumentId);
    const merged: Ticker = prev ? { ...prev, ...Object.fromEntries(Object.entries(tk).filter(([, v]) => v !== null && v !== undefined)) } as Ticker : tk;
    this.tickers.set(tk.instrumentId, merged);
    this.bus.emit('ticker', merged);
  }

  onBook(b: BookSnapshot) {
    this.books.set(b.instrumentId, b);
    const tk = this.tickers.get(b.instrumentId);
    if (tk && b.valid && b.bids[0] && b.asks[0]) { tk.bid = b.bids[0].p; tk.ask = b.asks[0].p; }
    this.bus.emit('book', b);
  }

  pushIntel(x: Omit<IntelItem, 'id' | 'ts'> & { ts?: number; id?: string }) {
    const item: IntelItem = { id: x.id ?? uid('i'), ts: x.ts ?? now(), ...x } as IntelItem;
    this.intel.push(item);
    if (this.intel.length > 1500) this.intel.splice(0, this.intel.length - 1500);
    this.bus.emit('intel', item);
    return item;
  }

  /** Mid price from a valid fresh book, else last trade, with age. */
  ref(id: string): { price: number | null; ts: number | null; bid: number | null; ask: number | null; source: 'book' | 'trade' | 'none' } {
    const b = this.books.get(id);
    if (b?.valid && b.bids[0] && b.asks[0] && now() - b.ts < 10_000) return { price: (b.bids[0].p + b.asks[0].p) / 2, ts: b.ts, bid: b.bids[0].p, ask: b.asks[0].p, source: 'book' };
    const tk = this.tickers.get(id);
    if (tk?.last) return { price: tk.last, ts: tk.ts, bid: tk.bid, ask: tk.ask, source: 'trade' };
    return { price: null, ts: null, bid: null, ask: null, source: 'none' };
  }

  /** Sub-minute candles from live trades. Coverage begins when AXON started receiving (or backfilled) trades. */
  subMinute(id: string, tf: Timeframe): Candle[] {
    const s = this.second(id).candles;
    if (tf === '1s') return s.map((c) => ({ ...c }));
    return resample(s, tf, now(), true);
  }

  venueHealthy(venue: string) {
    const h = healthRegistry.get(venue);
    return h ? h.status() === 'live' : false;
  }
}

export const hub = new MarketHub();
