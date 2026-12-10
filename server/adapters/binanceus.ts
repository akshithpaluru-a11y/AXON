// Binance.US public market data (US-accessible entity; Binance.com is geo-blocked from this jurisdiction).
// WS trade + 24h ticker streams, REST klines (native for every intraday/long TF, includes taker-buy volume).
// In trade events `m` = buyer is maker, so aggressor = m ? sell : buy.
import type { Candle } from '../../shared/types';
import type { Timeframe } from '../../shared/timeframes';
import { fetchJson, now } from '../core/util';
import { ASSETS, onVenue } from '../core/registry';
import { hub } from '../market/hub';
import { health } from '../market/health';
import { WsClient } from './ws';

const h = health('binanceus', 30_000, 'Binance.US WS (trade, 24h ticker) — USD pairs');
let client: WsClient | null = null;

export function startBinanceUS() {
  const streams = ASSETS.filter((a) => onVenue(a, 'binanceus')).flatMap((a) => [`${a.id.toLowerCase()}usd@trade`, `${a.id.toLowerCase()}usd@ticker`]).join('/');
  client = new WsClient('binanceus', {
    url: `wss://stream.binance.us:9443/stream?streams=${streams}`,
    health: h,
    watchdogMs: 60_000,
    onOpen: () => {},
    onMessage: (m) => {
      const d = m.data;
      if (!d) return;
      if (d.e === 'trade') {
        h.message(d.T);
        hub.onTrade({ instrumentId: `binanceus:${d.s}`, id: String(d.t), price: +d.p, size: +d.q, side: d.m ? 'sell' : 'buy', sideMethod: 'exchange', ts: d.T, recv: now() });
      } else if (d.e === '24hrTicker') {
        h.message(d.E);
        hub.onTicker({ instrumentId: `binanceus:${d.s}`, last: +d.c, bid: +d.b || null, ask: +d.a || null, open24h: +d.o, high24h: +d.h, low24h: +d.l, vol24h: +d.v, ts: d.E, source: 'Binance.US 24h ticker' });
      }
    },
  });
  client.start();
}
export function stopBinanceUS() { client?.stop(); }

const NATIVE: Partial<Record<Timeframe, string>> = { '1m': '1m', '3m': '3m', '5m': '5m', '15m': '15m', '30m': '30m', '1h': '1h', '4h': '4h', '1d': '1d', '1w': '1w', '1M': '1M' };
const DUR: Record<string, number> = { '1m': 6e4, '3m': 18e4, '5m': 3e5, '15m': 9e5, '30m': 18e5, '1h': 36e5, '4h': 144e5, '1d': 864e5, '1w': 6048e5 };

export async function bnusCandles(symbol: string, tf: Timeframe, end: number, limit = 500): Promise<Candle[]> {
  const iv = NATIVE[tf];
  if (!iv) throw new Error(`Binance.US has no native ${tf} klines`);
  const rows = await fetchJson<any[]>(`https://api.binance.us/api/v3/klines?symbol=${symbol}&interval=${iv}&endTime=${end - 1}&limit=${Math.min(1000, limit)}`);
  const nowMs = now();
  return rows.map((r) => {
    const v = +r[5], bv = +r[9];
    const dur = DUR[iv];
    return { t: r[0], o: +r[1], h: +r[2], l: +r[3], c: +r[4], v, q: +r[7], n: r[8], bv, sv: v - bv, complete: dur ? r[0] + dur <= nowMs : r[6] < nowMs };
  });
}
export const binanceusHealth = h;
