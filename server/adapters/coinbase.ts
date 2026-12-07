// Coinbase Exchange public market data: WS ticker/matches/level2_batch + REST candles/trades.
// Docs: https://docs.cdp.coinbase.com/exchange/ — public endpoints, no credentials.
// Note: in `matches` and REST trades, `side` is the MAKER side; the aggressor is the opposite side.
import type { Candle, Trade } from '../../shared/types';
import type { Timeframe } from '../../shared/timeframes';
import { fetchJson, log, now } from '../core/util';
import { instrumentsFor } from '../core/registry';
import { hub } from '../market/hub';
import { health } from '../market/health';
import { L2Book } from '../market/book';
import { WsClient } from './ws';

const REST = 'https://api.exchange.coinbase.com';
export const CB_NATIVE_GRANULARITY: Partial<Record<Timeframe, number>> = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '1d': 86400 };

const h = health('coinbase', 10_000, 'Coinbase Exchange WS (ticker, matches, level2_batch)');
const books = new Map<string, L2Book>();
const lastTradeId = new Map<string, number>();
let client: WsClient | null = null;
let bookTimer: ReturnType<typeof setInterval> | null = null;

const idOf = (product: string) => `coinbase:${product}`;
const aggressor = (makerSide: string) => (makerSide === 'buy' ? 'sell' : makerSide === 'sell' ? 'buy' : 'unknown') as Trade['side'];

export function startCoinbase() {
  const products = instrumentsFor('coinbase').map((i) => i.native);
  client = new WsClient('coinbase', {
    url: 'wss://ws-feed.exchange.coinbase.com',
    health: h,
    watchdogMs: 20_000,
    onOpen: (send) => {
      for (const p of products) books.get(idOf(p))?.invalidate('resubscribing');
      send({ type: 'subscribe', product_ids: products, channels: ['ticker', 'matches', 'level2_batch', 'heartbeat'] });
    },
    onClose: () => { for (const b of books.values()) { b.invalidate('feed disconnected'); hub.onBook(b.snap()); } },
    onMessage: (m) => handle(m),
  });
  client.start();
  // Publish book snapshots at a bounded rate (raw deltas stay server-side).
  bookTimer = setInterval(() => {
    for (const b of books.values()) {
      if (b.valid && !b.check()) { client?.resync(`${b.instrumentId}: ${b.reason}`); continue; }
      hub.onBook(b.snap(50));
    }
  }, 250);
}

export function stopCoinbase() { client?.stop(); if (bookTimer) clearInterval(bookTimer); }

function handle(m: any) {
  const ts = m.time ? Date.parse(m.time) : undefined;
  h.message(ts);
  switch (m.type) {
    case 'ticker': {
      hub.onTicker({
        instrumentId: idOf(m.product_id), last: +m.price, bid: +m.best_bid || null, ask: +m.best_ask || null,
        open24h: +m.open_24h || null, high24h: +m.high_24h || null, low24h: +m.low_24h || null, vol24h: +m.volume_24h || null,
        ts: ts ?? now(), source: 'Coinbase Exchange ticker',
      });
      break;
    }
    case 'match':
    case 'last_match': {
      const id = idOf(m.product_id);
      const tid = Number(m.trade_id);
      const prev = lastTradeId.get(id);
      if (prev !== undefined && tid > prev + 1 && m.type === 'match') {
        h.gaps++;
        void backfillGap(m.product_id, prev, tid);
      }
      if (prev === undefined || tid > prev) lastTradeId.set(id, tid);
      hub.onTrade({ instrumentId: id, id: String(tid), price: +m.price, size: +m.size, side: aggressor(m.side), sideMethod: 'exchange', ts: ts ?? now(), recv: now() });
      break;
    }
    case 'snapshot': {
      const id = idOf(m.product_id);
      let b = books.get(id);
      if (!b) { b = new L2Book(id, 50); books.set(id, b); }
      b.snapshot(m.bids.map((x: string[]) => [+x[0], +x[1]]), m.asks.map((x: string[]) => [+x[0], +x[1]]), now());
      break;
    }
    case 'l2update': {
      const b = books.get(idOf(m.product_id));
      if (!b || !b.valid) return; // deltas without a snapshot are not usable
      for (const [side, p, s] of m.changes) b.update(side === 'buy' ? 'bid' : 'ask', +p, +s, ts ?? now());
      break;
    }
    case 'error':
      h.lastError = m.message;
      log('warn', 'coinbase', `ws error: ${m.message} ${m.reason ?? ''}`);
      break;
  }
}

/** Recover missed trades (trade_id gap) from REST. Pagination: `after=X` returns trades with id < X. */
async function backfillGap(product: string, lastSeen: number, nextId: number) {
  try {
    const rows = await fetchJson<any[]>(`${REST}/products/${product}/trades?limit=1000&after=${nextId}`);
    let n = 0;
    for (const r of rows) {
      if (r.trade_id > lastSeen && r.trade_id < nextId) {
        hub.onTrade({ instrumentId: idOf(product), id: String(r.trade_id), price: +r.price, size: +r.size, side: aggressor(r.side), sideMethod: 'exchange', ts: Date.parse(r.time), recv: now() });
        n++;
      }
    }
    log('debug', 'coinbase', `gap ${product} ${lastSeen}->${nextId}: recovered ${n}/${nextId - lastSeen - 1}`);
  } catch (e) {
    log('warn', 'coinbase', `gap backfill failed for ${product}: ${(e as Error).message}`);
  }
}

/** Fetch official candles for [start, end). Coinbase returns at most 300 per request, newest first. */
export async function cbCandles(product: string, granularity: number, start: number, end: number): Promise<Candle[]> {
  const out = new Map<number, Candle>();
  const step = granularity * 1000 * 300;
  for (let s = start; s < end; s += step) {
    const e = Math.min(end, s + step);
    const rows = await fetchJson<number[][]>(`${REST}/products/${product}/candles?granularity=${granularity}&start=${new Date(s).toISOString()}&end=${new Date(e).toISOString()}`);
    for (const r of rows) {
      const t = r[0] * 1000;
      if (t < start || t >= end) continue;
      out.set(t, { t, l: r[1], h: r[2], o: r[3], c: r[4], v: r[5] });
    }
  }
  const nowMs = now();
  return [...out.values()].sort((a, b) => a.t - b.t).map((c) => ({ ...c, complete: c.t + granularity * 1000 <= nowMs }));
}

/** Most recent trades (up to `pages` x 1000) for sub-minute backfill. */
export async function cbRecentTrades(product: string, pages = 3): Promise<Trade[]> {
  const out: Trade[] = [];
  let after: number | null = null;
  for (let i = 0; i < pages; i++) {
    const rows: any[] = await fetchJson<any[]>(`${REST}/products/${product}/trades?limit=1000${after ? `&after=${after}` : ''}`);
    if (!rows.length) break;
    for (const r of rows) out.push({ instrumentId: idOf(product), id: String(r.trade_id), price: +r.price, size: +r.size, side: aggressor(r.side), sideMethod: 'exchange', ts: Date.parse(r.time), recv: now() });
    after = Math.min(...rows.map((r) => r.trade_id));
  }
  return out;
}

export const coinbaseHealth = h;
export const coinbaseBooks = books;
