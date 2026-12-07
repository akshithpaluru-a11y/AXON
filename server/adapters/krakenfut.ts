// Kraken Futures public data: perpetual tickers (mark, index, funding, OI) via REST poll, and the public trade
// feed via WS, which labels forced-liquidation trades (type = "liquidation"): these are OBSERVED liquidations.
// PF_ contracts are linear multi-collateral perps quoted in USD; 1 contract = 1 unit of base; funding is hourly.
import { fetchJson, log, now } from '../core/util';
import { INSTRUMENTS } from '../core/registry';
import { hub } from '../market/hub';
import { health } from '../market/health';
import { WsClient } from './ws';

export interface PerpState {
  instrumentId: string; asset: string; symbol: string;
  mark: number; index: number; last: number; bid: number; ask: number;
  fundingRelHourly: number;       // relative funding rate per 1h interval (venue convention)
  fundingRelHourlyPred: number | null;
  openInterest: number;           // contracts (= base units for PF_)
  oiUsd: number;
  vol24hUsd: number;
  change24h: number;
  basis: number;                  // (mark - index) / index
  suspended: boolean;
  ts: number;
}

const h = health('krakenfut', 20_000, 'Kraken Futures REST tickers (5s) + WS trade feed (liquidations)');
const hWs = health('krakenfut-ws', 60_000, 'Kraken Futures WS trade feed');
export const perps = new Map<string, PerpState>();
/** 1-minute samples of OI and funding for change detection (last 24h). */
export const perpHistory = new Map<string, { t: number; oi: number; funding: number; mark: number; basis: number }[]>();
let pollTimer: ReturnType<typeof setInterval> | null = null;
let client: WsClient | null = null;

async function poll() {
  try {
    const r = await fetchJson<any>('https://futures.kraken.com/derivatives/api/v3/tickers', { timeoutMs: 8000, retries: 1 });
    h.up();
    h.message(r.serverTime ? Date.parse(r.serverTime) : undefined);
    const bySym = new Map<string, any>(r.tickers.map((t: any) => [t.symbol, t]));
    for (const inst of INSTRUMENTS.filter((i) => i.venue === 'krakenfut')) {
      const t = bySym.get(inst.native);
      if (!t) { inst.status = 'unavailable'; continue; }
      const st: PerpState = {
        instrumentId: inst.id, asset: inst.asset, symbol: inst.native,
        mark: t.markPrice, index: t.indexPrice, last: t.last, bid: t.bid, ask: t.ask,
        fundingRelHourly: t.relativeFundingRate, fundingRelHourlyPred: t.relativeFundingRatePrediction ?? null,
        openInterest: t.openInterest, oiUsd: t.openInterest * t.markPrice, vol24hUsd: t.volumeQuote,
        change24h: t.change24h, basis: t.indexPrice ? (t.markPrice - t.indexPrice) / t.indexPrice : NaN,
        suspended: !!t.suspended, ts: t.lastTime ? Date.parse(t.lastTime) : now(),
      };
      perps.set(inst.id, st);
      hub.onTicker({ instrumentId: inst.id, last: t.last, bid: t.bid, ask: t.ask, open24h: t.open24h, high24h: t.high24h, low24h: t.low24h, vol24h: t.vol24h, ts: now(), source: 'Kraken Futures tickers' });
      const hist = perpHistory.get(inst.id) ?? [];
      const minute = Math.floor(now() / 60_000) * 60_000;
      const sample = { t: minute, oi: st.openInterest, funding: st.fundingRelHourly, mark: st.mark, basis: st.basis };
      if (hist.length && hist[hist.length - 1].t === minute) hist[hist.length - 1] = sample; else hist.push(sample);
      if (hist.length > 1440) hist.shift();
      perpHistory.set(inst.id, hist);
    }
  } catch (e) {
    h.down((e as Error).message);
    log('warn', 'krakenfut', `ticker poll failed: ${(e as Error).message}`);
  }
}

export function startKrakenFutures() {
  void poll();
  pollTimer = setInterval(poll, 5000);
  const products = INSTRUMENTS.filter((i) => i.venue === 'krakenfut').map((i) => i.native);
  const seen = new Set<string>();
  const ingest = (t: any, productId: string) => {
    const uidStr = String(t.uid ?? `${t.seq}`);
    if (seen.has(uidStr)) return;
    seen.add(uidStr);
    if (seen.size > 20_000) seen.clear();
    hub.onTrade({
      instrumentId: `krakenfut:${productId}`, id: uidStr, price: +t.price, size: +t.qty,
      side: t.side === 'buy' ? 'buy' : t.side === 'sell' ? 'sell' : 'unknown', sideMethod: 'exchange',
      ts: +t.time, recv: now(), liquidation: t.type === 'liquidation',
    });
  };
  client = new WsClient('krakenfut-ws', {
    url: 'wss://futures.kraken.com/ws/v1',
    health: hWs,
    watchdogMs: 90_000,
    onOpen: (send) => send({ event: 'subscribe', feed: 'trade', product_ids: products }),
    onMessage: (m) => {
      if (m.feed === 'trade_snapshot') { hWs.message(); for (const t of m.trades ?? []) ingest(t, m.product_id); }
      else if (m.feed === 'trade') { hWs.message(+m.time); ingest(m, m.product_id); }
      else hWs.message();
    },
  });
  client.start();
}

export function stopKrakenFutures() { if (pollTimer) clearInterval(pollTimer); client?.stop(); }

export async function fundingHistory(symbol: string) {
  const r = await fetchJson<any>(`https://futures.kraken.com/derivatives/api/v4/historicalfundingrates?symbol=${encodeURIComponent(symbol)}`);
  return (r.rates as any[]).slice(-24 * 30).map((x) => ({ t: Date.parse(x.timestamp), rel: x.relativeFundingRate, abs: x.fundingRate }));
}

/** OI change over the last `minutes`, as a fraction of contracts (not notional, so price moves don't masquerade as OI change). */
export function oiChange(instrumentId: string, minutes: number): number | null {
  const hist = perpHistory.get(instrumentId);
  if (!hist || hist.length < 2) return null;
  const last = hist[hist.length - 1];
  const target = last.t - minutes * 60_000;
  const past = hist.find((x) => x.t >= target);
  if (!past || past === last || past.t > target + 2 * 60_000) return null;
  return past.oi > 0 ? (last.oi - past.oi) / past.oi : null;
}

export const krakenFutHealth = h;
