// Intelligence agents (read-only): market intelligence, news, technical, on-chain (blocked), health.
import { register } from './runtime';
import { shared, type TechView } from './state';
import { computeFeatures, correlationMatrix } from '../analytics/features';
import { classify as classifyRegime, regimes } from '../analytics/regime';
import { scan } from '../analytics/scanner';
import { bars } from '../analytics/bars';
import { ema } from '../../shared/indicators';
import { hub } from '../market/hub';
import { allHealth } from '../market/health';
import { ingestNews } from './news';
import { remember, pendingOutcomes, recordOutcome, FEATURE_NAMES } from './memory';
import { ASSET_IDS } from '../core/registry';
import { now } from '../core/util';
import { macro } from '../adapters/macro';
import { llmEnabled, llmBrief } from './llm';

const lastSnapshot = new Map<string, number>();

export const A01 = register({
  id: 'A01-market', name: 'Market Intelligence', role: 'Price action, momentum, volume, correlations, regime and anomaly scanning',
  kind: 'deterministic', tools: ['get_features', 'get_regime', 'scan_market', 'write_memory'], dataSources: ['Coinbase bars', 'live books/trades', 'Kraken Futures'],
  intervalMs: 30_000, timeoutMs: 20_000, canTrade: false,
  async run(ctx) {
    let findings = 0;
    const liq15 = hub.liquidations.filter((l) => l.ts > now() - 15 * 60_000);
    for (const a of ctx.assets) {
      const f = computeFeatures(a);
      shared.features.set(a, f);
      const liqA = liq15.filter((l) => l.asset === a).reduce((s, l) => s + l.usd, 0);
      const r = regimes.update(classifyRegime(f, liqA));
      shared.regimes.set(a, r);
      for (const s of scan(f)) {
        findings++;
        hub.pushIntel({ type: 'scanner', severity: s.severity, title: s.title, body: s.detail, assets: [a], source: 'A01 scanner (rules scanner-v1)', kind: 'computed', meta: { kind: s.kind, value: s.value, threshold: s.threshold } });
        remember({ kind: 'computed', source: 'scanner-v1', asset: a, agent: 'A01-market', confidence: null, content: s.title, evidence: s, conditions: { regime: r } });
      }
      // point-in-time state snapshot every 5 minutes (feeds MEM similarity search; outcome labelled 1h later)
      if (f.quality !== 'insufficient' && now() - (lastSnapshot.get(a) ?? 0) > 5 * 60_000) {
        lastSnapshot.set(a, now());
        remember({
          kind: 'computed', source: 'features-v1', asset: a, agent: 'A01-market', content: `${a} state: ${r.trend}/${r.vol} vol, rsi1h ${f.rsi1h.toFixed(1)}, 24h ${(f.ret24h * 100).toFixed(2)}%`,
          conditions: { regime: r, price: f.price }, features: FEATURE_NAMES.map((k) => (f as any)[k] as number), ref: `${f.price}`,
        });
      }
    }
    shared.correlations = correlationMatrix(ASSET_IDS, 72);
    const fs = [...shared.features.values()].filter((f) => Number.isFinite(f.ret24h));
    const rets = fs.map((f) => f.ret24h).sort((x, y) => x - y);
    const fund = fs.map((f) => f.fundingAnnualized).filter((x): x is number => x !== null);
    const liqAll = hub.liquidations;
    shared.market = {
      asOf: now(), breadthUp24h: rets.filter((x) => x > 0).length, n: rets.length, medianRet24h: rets[Math.floor(rets.length / 2)] ?? NaN,
      dispersion: rets.length ? rets[rets.length - 1] - rets[0] : NaN, btcRv24h: shared.features.get('BTC')?.rv24h ?? NaN,
      avgFundingAnn: fund.length ? fund.reduce((s, x) => s + x, 0) / fund.length : null,
      liq15mUsd: liq15.reduce((s, l) => s + l.usd, 0), liqTotalUsd: liqAll.reduce((s, l) => s + l.usd, 0), liqSince: hub.startedAt,
    };
    const btc = shared.regimes.get('BTC');
    return { summary: `${ctx.assets.length} assets; BTC ${btc?.trend ?? 'unknown'}/${btc?.vol ?? 'unknown'} vol; breadth ${shared.market.breadthUp24h}/${shared.market.n} up 24h; ${findings} scanner findings`, signals: findings, outputs: { findings } };
  },
});

export const A02 = register({
  id: 'A02-news', name: 'News Intelligence', role: 'Ingest, deduplicate, cluster, tag and classify crypto + macro news (untrusted content)',
  kind: 'deterministic', tools: ['fetch_rss(allow-listed)', 'tag_assets', 'classify_event', 'write_memory'], dataSources: ['CoinDesk', 'Cointelegraph', 'Decrypt', 'The Block', 'Federal Reserve RSS'],
  intervalMs: 120_000, timeoutMs: 60_000, canTrade: false,
  async run() {
    const fresh = await ingestNews();
    let pushed = 0;
    for (const n of fresh) {
      remember({ kind: 'fact', source: n.source, asset: n.assets[0] ?? null, agent: 'A02-news', confidence: n.credibility, content: `[${n.source}] ${n.title}`, evidence: { url: n.url, published: n.published_at, verification: n.verification }, ref: n.id });
      if (n.published_at < now() - 3 * 3600_000) continue; // do not flood the stream with backlog
      pushed++;
      hub.pushIntel({
        id: `news-${n.id}`, ts: n.published_at, type: n.event_type === 'macro' ? 'macro' : 'news', severity: n.impact === 'high' ? 'warn' : n.impact === 'medium' ? 'notice' : 'info',
        title: n.title, body: n.summary, assets: n.assets, source: n.source, url: n.url, kind: 'observed',
        meta: { event_type: n.event_type, verification: n.verification, credibility: n.credibility, sentiment: n.sentiment, cluster: n.cluster_id, ingestLagMs: n.ingested_at - n.published_at },
      });
    }
    return { summary: `${fresh.length} new items (${pushed} recent) from ${5} feeds`, signals: pushed };
  },
});

const trendOf = (c: number[], fast: number, slow: number): 'up' | 'down' | 'flat' => {
  const f = ema(c, fast).at(-1)!, s = ema(c, slow).at(-1)!;
  if (!Number.isFinite(f) || !Number.isFinite(s)) return 'flat';
  return f > s * 1.0005 ? 'up' : f < s * 0.9995 ? 'down' : 'flat';
};

/** Support/resistance from clustered swing pivots on 1h bars (fractal 3-left/3-right). */
export function pivotLevels(b: { h: number; l: number; c: number }[], price: number) {
  const piv: number[] = [];
  for (let i = 3; i < b.length - 3; i++) {
    const win = b.slice(i - 3, i + 4);
    if (b[i].h === Math.max(...win.map((x) => x.h))) piv.push(b[i].h);
    if (b[i].l === Math.min(...win.map((x) => x.l))) piv.push(b[i].l);
  }
  piv.sort((a, z) => a - z);
  const clusters: { p: number; n: number }[] = [];
  for (const p of piv) { const c = clusters.at(-1); if (c && Math.abs(p - c.p) / c.p < 0.004) { c.p = (c.p * c.n + p) / (c.n + 1); c.n++; } else clusters.push({ p, n: 1 }); }
  const strong = clusters.filter((c) => c.n >= 2);
  return {
    supports: strong.filter((c) => c.p < price).map((c) => c.p).sort((a, z) => z - a).slice(0, 3),
    resistances: strong.filter((c) => c.p > price).map((c) => c.p).sort((a, z) => a - z).slice(0, 3),
  };
}

export const A04 = register({
  id: 'A04-technical', name: 'Technical Analysis', role: 'Multi-timeframe trend structure, support/resistance, hypotheses with invalidation',
  kind: 'deterministic', tools: ['get_bars', 'pivot_levels', 'trend_alignment'], dataSources: ['Coinbase closed bars 5m/15m/1h'],
  intervalMs: 60_000, timeoutMs: 20_000, canTrade: false,
  async run(ctx) {
    let aligned = 0;
    for (const a of ctx.assets) {
      const b5 = bars(a, '5m'), b15 = bars(a, '15m'), b1h = bars(a, '1h');
      if (b1h.length < 60) continue;
      const price = hub.ref(`coinbase:${a}-USD`).price ?? b5.at(-1)?.c ?? NaN;
      const t: TechView = {
        asset: a, asOf: now(),
        trend5m: trendOf(b5.map((x) => x.c), 20, 50), trend15m: trendOf(b15.map((x) => x.c), 20, 50), trend1h: trendOf(b1h.map((x) => x.c), 20, 50),
        aligned: 'mixed', hypothesis: '', invalidation: '',
        ...pivotLevels(b1h.slice(-200), price),
      };
      t.aligned = t.trend5m === t.trend15m && t.trend15m === t.trend1h && t.trend1h !== 'flat' ? t.trend1h : 'mixed';
      if (t.aligned !== 'mixed') aligned++;
      const s0 = t.supports[0], r0 = t.resistances[0];
      t.hypothesis = t.aligned === 'up' ? `Trend aligned up on 5m/15m/1h${r0 ? `; next resistance ${r0.toPrecision(6)}` : ''}`
        : t.aligned === 'down' ? `Trend aligned down on 5m/15m/1h${s0 ? `; next support ${s0.toPrecision(6)}` : ''}` : 'No timeframe alignment';
      t.invalidation = t.aligned === 'up' ? (s0 ? `1h close below ${s0.toPrecision(6)}` : '1h EMA20 crossing below EMA50') : t.aligned === 'down' ? (r0 ? `1h close above ${r0.toPrecision(6)}` : '1h EMA20 crossing above EMA50') : 'n/a';
      shared.tech.set(a, t);
    }
    return { summary: `${shared.tech.size} assets analysed; ${aligned} with 3-timeframe alignment`, signals: aligned };
  },
});

export const A05 = register({
  id: 'A05-onchain', name: 'On-Chain Intelligence', role: 'Wallet flows, exchange deposits/withdrawals, stablecoin supply, protocol activity',
  kind: 'deterministic', tools: [], dataSources: [], intervalMs: null, timeoutMs: 10_000, canTrade: false,
  blockedReason: () => 'BLOCKED: no indexed on-chain data provider configured (requires a licensed API key, e.g. Glassnode / Arkham / Nansen / Whale Alert). No on-chain activity is shown rather than inferred.',
});

let lastStatus = new Map<string, string>();
export const A10 = register({
  id: 'A10-health', name: 'Observability', role: 'Monitor data feed health, staleness and recoveries; raise system events',
  kind: 'deterministic', tools: ['get_health'], dataSources: ['all adapters'], intervalMs: 15_000, timeoutMs: 5000, canTrade: false,
  async run() {
    let changes = 0;
    for (const h of allHealth()) {
      const prev = lastStatus.get(h.source);
      if (prev && prev !== h.status) {
        changes++;
        hub.pushIntel({ type: 'system', severity: h.status === 'live' ? 'info' : 'warn', title: `${h.source}: ${prev} → ${h.status}`, body: h.lastError ?? undefined, assets: [], source: 'A10 observability', kind: 'observed' });
      }
      lastStatus.set(h.source, h.status);
    }
    return { summary: `${lastStatus.size} sources checked; ${changes} status changes` };
  },
});

/** Outcome labelling: 1h after each state snapshot, record the realized forward return from official bars. */
export const A08label = async () => {
  let n = 0;
  for (const o of pendingOutcomes(3600_000 + 5 * 60_000, 200)) {
    const b = bars(o.asset, '5m');
    const t0 = o.ts, t1 = o.ts + 3600_000;
    const start = b.find((x) => x.t >= t0), end = b.find((x) => x.t >= t1);
    if (!start || !end) continue;
    recordOutcome(o.id, { ret1h: end.c / start.o - 1, from: start.t, to: end.t, availableAt: end.t + 300_000, source: 'Coinbase 5m official bars' });
    n++;
  }
  return n;
};

export const A09brief = async () => {
  const m = shared.market;
  const btc = shared.features.get('BTC'), eth = shared.features.get('ETH');
  const g = macro.global;
  const parts = [
    btc?.price ? `BTC ${btc.price.toFixed(0)} (${(btc.ret24h * 100).toFixed(2)}% 24h, ${shared.regimes.get('BTC')?.trend ?? 'unknown'})` : 'BTC price unavailable',
    eth?.price ? `ETH ${eth.price.toFixed(1)} (${(eth.ret24h * 100).toFixed(2)}% 24h)` : '',
    m ? `breadth ${m.breadthUp24h}/${m.n} up; median 24h ${(m.medianRet24h * 100).toFixed(2)}%` : '',
    m?.avgFundingAnn != null ? `avg perp funding ${(m.avgFundingAnn * 100).toFixed(1)}% ann.` : '',
    g ? `BTC dominance ${g.btcDominance.toFixed(1)}%` : '',
    macro.sentiment ? `F&G ${macro.sentiment.value} (${macro.sentiment.label})` : '',
  ].filter(Boolean);
  const text = parts.join(' · ');
  shared.brief = { asOf: now(), text, source: 'deterministic' };
  if (llmEnabled()) {
    const r = await llmBrief(text);
    if (r) shared.brief = { asOf: now(), text: r.text, source: 'llm', model: r.model };
  }
  return text;
};
