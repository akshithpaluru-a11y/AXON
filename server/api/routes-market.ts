// Market-data API. Every response carries its source and as-of time; unavailable data says why.
import { get, put, post, del, body, q, qn, need, ApiError } from './http';
import { isTimeframe, TIMEFRAMES } from '../../shared/timeframes';
import { ASSETS, INSTRUMENTS, instrumentById, primaryId, spotFor, perpFor, VENUE_LABEL, TAXONOMY_VERSION } from '../core/registry';
import { getCandles } from '../market/candles';
import { hub } from '../market/hub';
import { allHealth } from '../market/health';
import { depthWithin } from '../market/book';
import { footprint, heatmap } from '../market/flow';
import { perps, perpHistory, fundingHistory } from '../adapters/krakenfut';
import { KRAKEN_BOOK_ASSETS } from '../adapters/kraken';
import { macro } from '../adapters/macro';
import { shared } from '../agents/state';
import { recentNews, newsStats, FEEDS } from '../agents/news';
import { searchMemory, similarStates, FEATURE_NAMES } from '../agents/memory';
import { REGIME_METHOD } from '../analytics/regime';
import { listAlerts, createAlert, cancelAlert } from '../market/alerts';
import { getDb, j, pj } from '../core/db';
import { now } from '../core/util';
import { bars } from '../analytics/bars';

const inst = (id: string | null) => { const i = instrumentById.get(need(id, 'id')); if (!i) throw new ApiError(404, 'unknown instrument'); return i; };

get('/instruments', () => ({ assets: ASSETS, instruments: INSTRUMENTS, venues: VENUE_LABEL, taxonomy: TAXONOMY_VERSION, timeframes: TIMEFRAMES }));

get('/candles', async (_r, _p, url) => {
  const i = inst(q(url, 'id'));
  const tf = need(q(url, 'tf'), 'tf');
  if (!isTimeframe(tf)) throw new ApiError(400, 'bad timeframe');
  const end = q(url, 'end') ? Number(q(url, 'end')) : undefined;
  return getCandles(i.id, tf, end, qn(url, 'limit', 500, 10, 1500));
});

// Recent official closes for every tracked asset, for sparklines and normalized-performance charts.
get('/sparks', (_r, _p, url) => {
  const tf = q(url, 'tf') ?? '1h';
  if (tf !== '5m' && tf !== '15m' && tf !== '1h') throw new ApiError(400, 'tf must be 5m, 15m or 1h');
  const n = qn(url, 'n', 48, 2, 300);
  const series: Record<string, { t: number; c: number }[]> = {};
  for (const a of ASSETS) series[a.id] = bars(a.id, tf).slice(-n).map((b) => ({ t: b.t, c: b.c }));
  return { asOf: now(), tf, source: 'Coinbase official closed bars', series };
});

get('/tickers', () => {
  const out: Record<string, unknown> = {};
  for (const [id, t] of hub.tickers) out[id] = { ...t, age: now() - t.ts };
  return { asOf: now(), tickers: out };
});

get('/book', (_r, _p, url) => {
  const i = inst(q(url, 'id'));
  const b = hub.books.get(i.id);
  if (!b) return { id: i.id, available: false, reason: i.venue === 'binanceus' ? 'Binance.US book not subscribed (ticker+trades only)'
    : i.venue === 'kraken' && !KRAKEN_BOOK_ASSETS.includes(i.asset) ? `Kraken book feed is on for ${KRAKEN_BOOK_ASSETS.join(', ') || 'no coins'} only, to save CPU (AXON_KRAKEN_BOOKS=all turns on every coin)` : 'no book received yet' };
  const n = qn(url, 'depth', 50, 1, 200);
  return { id: i.id, available: true, ts: b.ts, age: now() - b.ts, valid: b.valid, reason: b.reason, bids: b.bids.slice(0, n), asks: b.asks.slice(0, n), depth: { '10bps': depthWithin(b, 10), '50bps': depthWithin(b, 50), '100bps': depthWithin(b, 100) } };
});

get('/trades', (_r, _p, url) => {
  const i = inst(q(url, 'id'));
  const tape = hub.tapes.get(i.id);
  const n = qn(url, 'limit', 200, 1, 2000);
  return { id: i.id, coverageFrom: tape?.first ?? null, trades: (tape?.buf ?? []).slice(-n) };
});

get('/footprint', (_r, _p, url) => {
  const i = inst(q(url, 'id'));
  const tf = q(url, 'tf') ?? '1m';
  if (!isTimeframe(tf)) throw new ApiError(400, 'bad timeframe');
  return footprint(i.id, tf, qn(url, 'bars', 30, 1, 120), q(url, 'tick') ? Number(q(url, 'tick')) : undefined);
});

get('/heatmap', (_r, _p, url) => heatmap(inst(q(url, 'id')).id, qn(url, 'seconds', 600, 30, 1800)));

get('/cvd', (_r, _p, url) => {
  const i = inst(q(url, 'id'));
  const trades = hub.tapes.get(i.id)?.buf ?? [];
  const step = qn(url, 'step', 5000, 1000, 60000);
  const out: { t: number; cvd: number; p: number }[] = [];
  let cvd = 0;
  for (const t of trades) {
    cvd += t.side === 'buy' ? t.size : t.side === 'sell' ? -t.size : 0;
    const bt = Math.floor(t.ts / step) * step;
    if (out.length && out[out.length - 1].t === bt) { out[out.length - 1].cvd = cvd; out[out.length - 1].p = t.price; } else out.push({ t: bt, cvd, p: t.price });
  }
  return { id: i.id, coverageFrom: trades[0]?.ts ?? null, step, series: out, note: 'Cumulative aggressor delta since AXON began recording this tape.' };
});

get('/market', () => ({
  asOf: now(), global: macro.global, sentiment: macro.sentiment, aggregates: shared.market, brief: shared.brief,
  assets: ASSETS.map((a) => {
    const f = shared.features.get(a.id);
    const r = hub.ref(primaryId(a.id));
    return { ...a, meta: macro.assets.get(a.id) ?? null, price: r.price, priceTs: r.ts, priceSource: r.source, ret24h: f?.ret24h ?? null, ret1h: f?.ret1h ?? null, rv24h: f?.rv24h ?? null, regime: shared.regimes.get(a.id) ?? null, funding: perps.get(perpFor(a.id)?.id ?? '')?.fundingRelHourly ?? null };
  }),
}));

get('/features', () => ({ asOf: now(), features: Object.fromEntries(shared.features), method: 'features-v1 (Coinbase official bars + live books)' }));
get('/regimes', () => ({ asOf: now(), regimes: Object.fromEntries(shared.regimes), method: REGIME_METHOD }));
get('/tech', () => ({ asOf: now(), tech: Object.fromEntries(shared.tech) }));
get('/correlations', () => ({ asOf: now(), matrix: shared.correlations, method: 'Pearson correlation of 1h log returns, last 72h, Coinbase official bars' }));

get('/derivs', () => ({
  asOf: now(), venue: 'Kraken Futures (PF_ linear perpetuals)',
  perps: [...perps.values()].map((p) => ({ ...p, history: (perpHistory.get(p.instrumentId) ?? []).slice(-240) })),
  liquidations: hub.liquidations.slice(-300), liqSince: hub.startedAt,
  blocked: { 'Binance Futures': 'HTTP 451 from this jurisdiction', Bybit: 'HTTP 403 from this jurisdiction', 'OKX / Hyperliquid': 'not used: US-person terms' },
}));

get('/funding', async (_r, _p, url) => {
  const sym = need(q(url, 'symbol'), 'symbol');
  if (!/^PF_[A-Z]+USD$/.test(sym)) throw new ApiError(400, 'bad symbol');
  return { symbol: sym, source: 'Kraken Futures historicalfundingrates', rates: await fundingHistory(sym) };
});

get('/xven', (_r, _p, url) => {
  const assets = q(url, 'asset') ? [q(url, 'asset')!] : ASSETS.map((a) => a.id);
  return {
    asOf: now(),
    rows: assets.map((a) => {
      const venues = (['coinbase', 'kraken', 'binanceus'] as const).filter((v) => spotFor(a, v)).map((v) => {
        const i = spotFor(a, v)!;
        const r = hub.ref(i.id);
        const b = hub.books.get(i.id);
        const spread = b?.valid && b.bids[0] && b.asks[0] ? ((b.asks[0].p - b.bids[0].p) / ((b.asks[0].p + b.bids[0].p) / 2)) * 1e4 : null;
        return { venue: v, id: i.id, price: r.price, ts: r.ts, age: r.ts ? now() - r.ts : null, source: r.source, spreadBps: spread, depth50: b?.valid ? depthWithin(b, 50) : null };
      });
      const p = perps.get(perpFor(a)?.id ?? '');
      const fresh = venues.filter((v) => v.price && v.age !== null && v.age < 30_000).map((v) => v.price!).sort((x, y) => x - y);
      const med = fresh.length ? fresh[Math.floor(fresh.length / 2)] : null;
      return { asset: a, median: med, venues: venues.map((v) => ({ ...v, devBps: med && v.price && v.age! < 30_000 ? ((v.price - med) / med) * 1e4 : null })), perp: p ? { mark: p.mark, index: p.index, basisBps: p.index ? ((p.mark - p.index) / p.index) * 1e4 : null, ts: p.ts } : null };
    }),
  };
});

get('/intel', (_r, _p, url) => {
  const type = q(url, 'type');
  const n = qn(url, 'limit', 300, 1, 1500);
  return { items: (type ? hub.intel.filter((i) => i.type === type) : hub.intel).slice(-n).reverse() };
});
get('/liquidations', () => ({ since: hub.startedAt, items: hub.liquidations.slice(-500).reverse(), source: 'Kraken Futures trade feed (type=liquidation)' }));

get('/news', (_r, _p, url) => ({ items: recentNews(qn(url, 'limit', 100, 1, 500), q(url, 'asset') ?? undefined), stats: newsStats, feeds: FEEDS }));

get('/health', () => ({ asOf: now(), sources: allHealth() }));

get('/memory/search', (_r, _p, url) => ({ results: searchMemory(q(url, 'q') ?? '', { asset: q(url, 'asset') ?? undefined, kind: q(url, 'kind') ?? undefined, limit: qn(url, 'limit', 50, 1, 200) }) }));
get('/memory/similar', (_r, _p, url) => {
  const a = need(q(url, 'asset'), 'asset');
  const f = shared.features.get(a);
  if (!f) throw new ApiError(409, 'features not computed yet');
  return { asset: a, featureNames: FEATURE_NAMES, query: FEATURE_NAMES.map((k) => (f as any)[k]), ...similarStates(a, FEATURE_NAMES.map((k) => (f as any)[k] as number), now(), qn(url, 'k', 20, 1, 100)) };
});
get('/memory/stats', () => {
  const db = getDb();
  return { total: (db.query('SELECT COUNT(*) n FROM observations').get() as any).n, labelled: (db.query('SELECT COUNT(*) n FROM observations WHERE outcome IS NOT NULL').get() as any).n, byKind: db.query('SELECT kind, COUNT(*) n FROM observations GROUP BY kind').all() };
});

get('/alerts', () => ({ alerts: listAlerts() }));
post('/alerts', async (req) => { const b = await body(req); return { id: createAlert(String(b.instrument), String(b.cond), Number(b.price), b.note ? String(b.note) : undefined) }; });
del('/alerts/:id', (_r, p) => { cancelAlert(p.id); return { ok: true }; });

get('/drawings/:key', (_r, p) => { const r = getDb().query('SELECT json, updated_at FROM drawings WHERE key=?').get(p.key) as any; return { key: p.key, drawings: pj(r?.json, []), updatedAt: r?.updated_at ?? null }; });
put('/drawings/:key', async (req, p) => {
  const b = await body(req);
  if (!Array.isArray(b.drawings) || b.drawings.length > 500) throw new ApiError(400, 'drawings must be an array (max 500)');
  if (!/^[\w:\/.\-]{1,120}$/.test(p.key)) throw new ApiError(400, 'bad key');
  getDb().query('INSERT OR REPLACE INTO drawings (key, json, updated_at) VALUES (?,?,?)').run(p.key, j(b.drawings), now());
  return { ok: true };
});

get('/workspaces', () => ({ items: (getDb().query('SELECT id, name, json, updated_at FROM workspaces ORDER BY updated_at DESC').all() as any[]).map((r) => ({ ...r, json: pj(r.json) })) }));
put('/workspaces/:id', async (req, p) => {
  const b = await body(req);
  if (!/^[\w\-]{1,60}$/.test(p.id)) throw new ApiError(400, 'bad id');
  getDb().query('INSERT OR REPLACE INTO workspaces (id, name, json, updated_at) VALUES (?,?,?,?)').run(p.id, String(b.name ?? p.id).slice(0, 80), j(b.layout ?? {}), now());
  return { ok: true };
});
