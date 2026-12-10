// Kraken Spot public market data: WS v2 ticker/trade/book (with CRC32 checksum verification) + REST OHLC.
// Docs: https://docs.kraken.com/api/ — public, no credentials. Trade `side` is the taker (aggressor) side.
import type { Candle } from '../../shared/types';
import { fetchJson, log, now } from '../core/util';
import { ASSETS as ALL_ASSETS, krakenV1Name, onVenue } from '../core/registry';
import { hub } from '../market/hub';
import { health } from '../market/health';
import { L2Book, krakenChecksum } from '../market/book';
import { WsClient } from './ws';
const ASSETS = ALL_ASSETS.filter((a) => onVenue(a, 'kraken')); // coins Kraken spot lists

// AXON_KRAKEN_BOOKS picks the coins that get the depth-25 book feed. For all 16 coins that feed is ~1,100 messages/s
// (~85% of all inbound messages; measured 7.4% of a core just to receive and parse, before book upkeep and checksums).
// Trading never reads Kraken's book: it uses Coinbase's book and Kraken's ticker price (cross-venue deviation). The book
// feeds the terminal's Kraken depth views and the BTC liquidity heatmap, so the default is BTC only.
// Values: a comma list of coins (default "BTC"), "all" for every coin, "0" for none.
export const KRAKEN_BOOK_ASSETS = parseBookAssets(process.env.AXON_KRAKEN_BOOKS);
export function parseBookAssets(v: string | undefined): string[] {
  const s = (v ?? 'BTC').trim();
  if (s === '0' || s === '' || /^(off|none)$/i.test(s)) return [];
  if (/^(1|all)$/i.test(s)) return ASSETS.map((a) => a.id);
  return s.split(',').map((x) => x.trim().toUpperCase()).filter((x) => ASSETS.some((a) => a.id === x));
}
const BOOKS = KRAKEN_BOOK_ASSETS.length > 0;
const bookSymbols = KRAKEN_BOOK_ASSETS.map((a) => `${a}/USD`);
const h = health('kraken', 15_000, BOOKS ? `Kraken Spot WS v2 (ticker, trade; book depth 25 + checksum for ${KRAKEN_BOOK_ASSETS.length === ASSETS.length ? 'all coins' : KRAKEN_BOOK_ASSETS.join(', ')})` : 'Kraken Spot WS v2 (ticker, trade; book feed off: AXON_KRAKEN_BOOKS=0)');
const books = new Map<string, L2Book>();
const precision = new Map<string, { price: number; qty: number }>();
let client: WsClient | null = null;
let timer: ReturnType<typeof setInterval> | null = null;
export const krakenStats = { checksumOk: 0, checksumFail: 0, resyncs: 0 };

const idOf = (sym: string) => `kraken:${sym}`;
const symbols = () => ASSETS.map((a) => `${a.id}/USD`);

async function loadPrecision() {
  const r = await fetchJson<any>('https://api.kraken.com/0/public/AssetPairs');
  const byWs = new Map<string, any>();
  for (const v of Object.values<any>(r.result)) if (v.wsname) byWs.set(v.wsname, v);
  for (const a of ASSETS) {
    const p = byWs.get(krakenV1Name(a.id));
    if (p) precision.set(`${a.id}/USD`, { price: p.pair_decimals, qty: p.lot_decimals });
  }
}

export async function startKraken() {
  try { await loadPrecision(); } catch (e) { log('warn', 'kraken', `precision load failed; checksum verification disabled: ${(e as Error).message}`); }
  client = new WsClient('kraken', {
    url: 'wss://ws.kraken.com/v2',
    health: h,
    watchdogMs: 30_000,
    onOpen: (send) => {
      for (const b of books.values()) b.invalidate('resubscribing');
      const symbol = symbols();
      send({ method: 'subscribe', params: { channel: 'ticker', symbol } });
      send({ method: 'subscribe', params: { channel: 'trade', symbol, snapshot: false } });
      if (BOOKS) send({ method: 'subscribe', params: { channel: 'book', symbol: bookSymbols, depth: 25 } });
    },
    onMessage: handle,
    // publish the invalidation so no consumer keeps treating the last snapshot as a live book
    onClose: () => { for (const b of books.values()) { b.invalidate('feed disconnected'); hub.onBook(b.snap(25)); } },
  });
  client.start();
  timer = setInterval(() => { for (const b of books.values()) if (b.valid) hub.onBook(b.snap(25)); }, 250);
}

export function stopKraken() { client?.stop(); if (timer) clearInterval(timer); }

function resubscribeBook(sym: string, reason: string) {
  krakenStats.resyncs++;
  h.gaps++;
  log('warn', 'kraken', `book resync ${sym}: ${reason}`);
  client?.send({ method: 'unsubscribe', params: { channel: 'book', symbol: [sym], depth: 25 } });
  setTimeout(() => client?.send({ method: 'subscribe', params: { channel: 'book', symbol: [sym], depth: 25 } }), 500);
}

function handle(m: any) {
  if (m.channel === 'heartbeat') { h.message(); return; }
  if (!m.channel || !Array.isArray(m.data)) { h.message(); return; }
  if (m.channel === 'ticker') {
    h.message();
    for (const d of m.data) {
      hub.onTicker({
        instrumentId: idOf(d.symbol), last: d.last, bid: d.bid, ask: d.ask,
        open24h: d.change !== undefined ? d.last - d.change : null, high24h: d.high, low24h: d.low, vol24h: d.volume,
        ts: now(), source: 'Kraken Spot ticker',
      });
    }
  } else if (m.channel === 'trade') {
    for (const d of m.data) {
      const ts = Date.parse(d.timestamp);
      h.message(ts);
      hub.onTrade({ instrumentId: idOf(d.symbol), id: String(d.trade_id), price: d.price, size: d.qty, side: d.side === 'buy' ? 'buy' : d.side === 'sell' ? 'sell' : 'unknown', sideMethod: 'exchange', ts, recv: now() });
    }
  } else if (m.channel === 'book') {
    for (const d of m.data) {
      const ts = d.timestamp ? Date.parse(d.timestamp) : now();
      h.message(m.type === 'update' ? ts : undefined);
      const id = idOf(d.symbol);
      let b = books.get(id);
      if (!b) { b = new L2Book(id, 25); books.set(id, b); }
      if (m.type === 'snapshot') {
        b.snapshot(d.bids.map((x: any) => [x.price, x.qty]), d.asks.map((x: any) => [x.price, x.qty]), ts);
      } else {
        if (!b.valid) continue;
        for (const x of d.bids) b.update('bid', x.price, x.qty, ts);
        for (const x of d.asks) b.update('ask', x.price, x.qty, ts);
        b.truncate(25);
      }
      const prec = precision.get(d.symbol);
      if (prec && typeof d.checksum === 'number') {
        const ours = krakenChecksum(b, prec.price, prec.qty);
        if (ours !== d.checksum >>> 0) {
          krakenStats.checksumFail++;
          b.invalidate('checksum mismatch');
          resubscribeBook(d.symbol, 'checksum mismatch');
          continue;
        }
        krakenStats.checksumOk++;
      }
      b.check();
    }
  }
}

const OHLC_MIN: Record<string, number> = { '1m': 1, '5m': 5, '15m': 15, '30m': 30, '1h': 60, '4h': 240, '1d': 1440, '1w': 10080 };
/** Kraken REST OHLC returns at most the most recent 720 candles. The last row is the uncommitted current candle. */
export async function krakenCandles(asset: string, tf: string): Promise<Candle[]> {
  const interval = OHLC_MIN[tf];
  if (!interval) throw new Error(`Kraken has no native ${tf} candles`);
  const pair = krakenV1Name(asset).replace('/', '');
  const r = await fetchJson<any>(`https://api.kraken.com/0/public/OHLC?pair=${pair}&interval=${interval}`);
  if (r.error?.length) throw new Error(r.error.join(','));
  const key = Object.keys(r.result).find((k) => k !== 'last')!;
  const nowMs = now();
  return r.result[key].map((x: any[]) => {
    const t = x[0] * 1000;
    return { t, o: +x[1], h: +x[2], l: +x[3], c: +x[4], v: +x[6], n: +x[7], q: +x[5] * +x[6], complete: t + interval * 60_000 <= nowMs };
  });
}

export const krakenHealth = h;
export const krakenBooks = books;
