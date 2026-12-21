// Kraken Futures public data: perpetual tickers (mark, index, funding, OI) via REST poll, and the public trade
// feed via WS, which labels forced-liquidation trades (type = "liquidation"): these are OBSERVED liquidations.
// PF_ contracts are linear multi-collateral perps quoted in USD; 1 contract = 1 unit of base; funding is hourly.
// Each hour's funding rate is also kept in the database (funding_rates), so funding for past hours survives restarts.
import { fetchJson, log, now, sleep } from '../core/util';
import { getDb } from '../core/db';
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
  ts: number;                     // when AXON polled it: how fresh mark, funding and OI are
  lastTradeTs: number | null;     // last trade on the contract; illiquid perps go minutes without one
}

const h = health('krakenfut', 20_000, 'Kraken Futures REST tickers (5s) + WS trade feed (liquidations)');
const hWs = health('krakenfut-ws', 60_000, 'Kraken Futures WS trade feed');
export const perps = new Map<string, PerpState>();
/** 1-minute samples of OI and funding for change detection (last 24h). */
export const perpHistory = new Map<string, { t: number; oi: number; funding: number; mark: number; basis: number }[]>();
let pollTimer: ReturnType<typeof setInterval> | null = null;
let fundingTimer: ReturnType<typeof setInterval> | null = null;
let client: WsClient | null = null;
const H = 3_600_000;
const perpSymbols = () => INSTRUMENTS.filter((i) => i.venue === 'krakenfut').map((i) => i.native);

async function poll() {
  try {
    const r = await fetchJson<any>('https://futures.kraken.com/derivatives/api/v3/tickers', { timeoutMs: 8000, retries: 1 });
    h.up();
    h.message(r.serverTime ? Date.parse(r.serverTime) : undefined);
    const polledAt = now();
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
        suspended: !!t.suspended, ts: polledAt, lastTradeTs: t.lastTime ? Date.parse(t.lastTime) : null,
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
    storeLiveFunding(polledAt);
  } catch (e) {
    h.down((e as Error).message);
    log('warn', 'krakenfut', `ticker poll failed: ${(e as Error).message}`);
  }
}

/** Hour start each perp's live rate was last stored for, so each hour is written once. */
const liveHour = new Map<string, number>();
let liveStoreWarned = false;
/** The ticker's rate holds for the whole hour and is the rate Kraken publishes for that hour start (checked against
 *  historicalfundingrates), so it is stored once an hour, a few minutes in. A published rate already stored for the
 *  hour wins. */
function storeLiveFunding(t: number) {
  const hour = Math.floor(t / H) * H;
  if (t - hour < 300_000) return; // give the venue time to switch to the new hour's rate (it takes under a minute)
  const due = [...perps.values()].filter((p) => p.ts === t && liveHour.get(p.instrumentId) !== hour && Number.isFinite(p.fundingRelHourly)); // this poll's only
  if (!due.length) return;
  try {
    const db = getDb();
    const ins = db.query('INSERT OR IGNORE INTO funding_rates (symbol, t, rate) VALUES (?, ?, ?)');
    db.transaction(() => { for (const p of due) ins.run(p.symbol, hour, p.fundingRelHourly); })();
    for (const p of due) liveHour.set(p.instrumentId, hour);
  } catch (e) {
    if (!liveStoreWarned) { liveStoreWarned = true; log('warn', 'krakenfut', `could not save live funding rates: ${(e as Error).message}`); }
  }
}

/** Store published hourly rates for one perp (t = hour start). They replace live samples for the same hours. */
export function storeFundingRates(symbol: string, rates: { t: number; rel: number }[]): number {
  const db = getDb();
  const up = db.query('INSERT INTO funding_rates (symbol, t, rate) VALUES (?, ?, ?) ON CONFLICT(symbol, t) DO UPDATE SET rate = excluded.rate');
  let n = 0;
  db.transaction(() => {
    for (const r of rates) if (Number.isFinite(r.t) && Number.isFinite(r.rel)) { up.run(symbol, Math.floor(r.t / H) * H, r.rel); n++; }
  })();
  return n;
}

/** Hours among the last `hours` finished hours that funding_rates has no rate for. The current hour is left out: the
 *  live poll stores it a few minutes in, and counting it would refetch every perp whenever a pass runs before that. */
function missingHours(symbol: string, hours: number, t = now()): number {
  const cur = Math.floor(t / H) * H;
  const r = getDb().query('SELECT COUNT(*) AS n FROM funding_rates WHERE symbol=? AND t>=? AND t<?').get(symbol, cur - hours * H, cur) as { n: number };
  return hours - r.n;
}

export type FundingFetcher = (symbol: string) => Promise<{ t: number; rel: number }[]>;
/**
 * Fetch Kraken's published hourly funding for each perp and store it, one request every gapMs so the ticker poll keeps
 * its share of the venue's rate limit. With onlyGaps, perps whose last day is complete are skipped (the live poll
 * normally fills each hour, and every request returns a year of history, about 1 MB). Never throws: failures end up
 * in one log line per pass.
 */
export async function loadFundingHistory(opts: { symbols?: string[]; gapMs?: number; onlyGaps?: boolean; fetcher?: FundingFetcher } = {}) {
  const symbols = opts.symbols ?? perpSymbols();
  const fetcher = opts.fetcher ?? ((s: string) => fundingHistory(s));
  const out = { stored: 0, fetched: 0, failed: [] as string[] };
  try { getDb(); } catch (e) {
    log('warn', 'krakenfut', `funding history not saved: ${(e as Error).message}`);
    return out;
  }
  for (const sym of symbols) {
    try {
      if (opts.onlyGaps && missingHours(sym, 24) === 0) continue;
      if (out.fetched++ && opts.gapMs) await sleep(opts.gapMs);
      out.stored += storeFundingRates(sym, await fetcher(sym));
    } catch (e) { out.failed.push(`${sym} (${(e as Error).message})`); }
  }
  if (out.failed.length) {
    log('warn', 'krakenfut', `funding history failed for ${out.failed.length} of ${symbols.length} perps: ${out.failed.slice(0, 5).join(', ')}${out.failed.length > 5 ? ', and more' : ''}`);
  }
  return out;
}

/** Load the last 30 days of hourly funding now, then fill any gaps every hour. */
function startFundingHistory() {
  void loadFundingHistory({ gapMs: 1500 }).then((r) => {
    if (r.fetched) log('info', 'krakenfut', `funding history: saved ${r.stored} hourly rates for ${r.fetched - r.failed.length} perps`);
  });
  fundingTimer = setInterval(() => void loadFundingHistory({ gapMs: 1500, onlyGaps: true }), H);
}

export function startKrakenFutures() {
  void poll();
  pollTimer = setInterval(poll, 5000);
  startFundingHistory();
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

export function stopKrakenFutures() { if (pollTimer) clearInterval(pollTimer); if (fundingTimer) clearInterval(fundingTimer); client?.stop(); }

/** Kraken's published hourly funding, newest `hours` of it. rel is the relative rate per hour (what the ticker's
 *  relativeFundingRate shows during that hour); abs is USD per contract. */
export async function fundingHistory(symbol: string, hours = 24 * 30) {
  const r = await fetchJson<any>(`https://futures.kraken.com/derivatives/api/v4/historicalfundingrates?symbol=${encodeURIComponent(symbol)}`);
  return (r.rates as any[]).slice(-hours).map((x) => ({ t: Date.parse(x.timestamp), rel: x.relativeFundingRate, abs: x.fundingRate }));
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
