import { Fragment, useMemo, useState } from 'react';
import { usePoll, useStore, select, goto } from '../lib/store';
import { px, pct, usd, cls, num, ago, dUtc, bps, ok, heat } from '../lib/fmt';
import { Card, Badge } from '../components/Layout';
import { Chart } from '../components/Chart';
import { WorldClock } from '../components/WorldClock';
import { NormChart } from '../components/NormChart';
import { Spark, Donut } from '../components/Spark';

const color = (r: number | null | undefined) => {
  if (!ok(r)) return '#111821';
  const k = Math.max(-1, Math.min(1, r / 0.08));
  // a quiet day stays graphite; colour builds with the size of the move (full at ±8%)
  return k >= 0 ? `rgba(var(--upbg),${0.08 + 0.74 * k})` : `rgba(var(--dnbg),${0.08 + 0.74 * -k})`;
};
const EMPTY: any[] = [];

/** Bloomberg launchpad: world clocks, heat-cell monitor with sparklines, main chart, normalized performance,
 *  market-cap treemap and breadth. Every number is from a live or official source; gaps show as —. */
export function MktPage() {
  const m = useStore((s) => s.market);
  const tickers = useStore((s) => s.tickers);
  const sel = useStore((s) => s.selected);
  const sparks = usePoll<any>('/sparks?tf=1h&n=24', 60_000).data;
  const [sort, setSort] = useState<string>('mcap');
  const rows = useMemo(() => {
    const a = [...(m?.assets ?? EMPTY)];
    const key = (x: any) => sort === 'mcap' ? x.meta?.mcap ?? 0 : sort === 'ret24h' ? x.ret24h ?? -9 : sort === 'ret1h' ? x.ret1h ?? -9 : sort === 'ret7d' ? x.meta?.change7d ?? -999 : x.rv24h ?? 0;
    return a.sort((x, y) => key(y) - key(x));
  }, [m, sort]);
  const H = ({ k, children }: { k: string; children: React.ReactNode }) => <th className="r" style={{ cursor: 'pointer', textDecoration: sort === k ? 'underline' : undefined }} onClick={() => setSort(k)}>{children}{sort === k ? ' ▾' : ''}</th>;
  const ag = m?.aggregates;
  const up = ag?.breadthUp24h ?? 0, n = ag?.n ?? 0;
  return (
    <div className="lp" style={{ gridTemplateRows: 'auto minmax(0, 1.2fr) minmax(0, 1fr)', gridTemplateColumns: 'minmax(380px, 1.1fr) 1fr minmax(230px, .62fr)' }}>
      <div style={{ gridColumn: '1 / -1' }}><WorldClock /></div>
      <div className="panel" style={{ gridRow: '2 / 4' }}>
        <div className="ph"><span className="ttl">Crypto monitor</span><div className="sp"><span className="dim2">{ago(m?.asOf)} ago · click to chart</span></div></div>
        <div className="pb">
          <table className="t">
            <thead><tr><th>Asset</th><th className="r">Last</th><H k="ret1h">1H</H><H k="ret24h">24H</H><H k="ret7d">7D</H><th style={{ width: 84 }}>24H trend</th><H k="mcap">Cap</H></tr></thead>
            <tbody>
              {rows.map((a: any) => {
                const id = `coinbase:${a.id}-USD`;
                const live = tickers[id]?.last ?? a.price;
                const s7 = ok(a.meta?.change7d) ? a.meta.change7d / 100 : null;
                return (
                  <tr key={a.id} className={sel === id ? 'sel' : ''} onClick={() => select(id)} onDoubleClick={() => goto('CHART')} style={{ cursor: 'pointer' }} title={`${a.name} · ${a.sector} · regime ${a.regime ? `${a.regime.trend}/${a.regime.vol}` : 'unknown'} · double-click for full chart`}>
                    <td><b className="amb">{a.id}</b> <span className="dim2" style={{ fontSize: 10 }}>{a.regime?.trend === 'trending_up' ? <span className="up">▲</span> : a.regime?.trend === 'trending_down' ? <span className="dn">▼</span> : a.regime ? '↔' : ''}</span></td>
                    <td className="r" style={{ color: '#fff', fontWeight: 600 }}>{px(live)}</td>
                    <td className="r"><span className="hc" style={heat(a.ret1h, 0.015)}>{pct(a.ret1h)}</span></td>
                    <td className="r"><span className="hc" style={heat(a.ret24h, 0.06)}>{pct(a.ret24h)}</span></td>
                    <td className="r"><span className="hc" style={heat(s7, 0.12)}>{pct(s7)}</span></td>
                    <td><Spark data={(sparks?.series?.[a.id] ?? EMPTY).map((p: any) => p.c)} w={80} h={18} /></td>
                    <td className="r dim">{usd(a.meta?.mcap, 1)}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
          <div className="note" style={{ padding: '4px 8px' }}>Last: Coinbase live. 1H/24H: Coinbase official bars. 7D and cap: CoinGecko. Trend: last 24 hourly closes.</div>
        </div>
      </div>
      <div className="panel" style={{ gridColumn: '2 / 4' }}><Chart id={sel} storageKey="mkt" compact initialTf="15m" /></div>
      <NormChart />
      <div className="col" style={{ gap: 6, minHeight: 0 }}>
        <div className="panel" style={{ flex: 'none' }}>
          <div className="ph"><span className="ttl">Market pulse</span></div>
          <div className="row" style={{ padding: '8px 10px', gap: 12, alignItems: 'center' }}>
            <Donut size={78} thick={11} parts={[{ v: up, c: '#19d68e', label: `${up} up` }, { v: n - up, c: '#ff4d61', label: `${n - up} down` }]} center={<><b style={{ fontSize: 16, color: '#fff' }}>{n ? `${up}/${n}` : '—'}</b><span className="dim2" style={{ fontSize: 9 }}>UP 24H</span></>} />
            <div className="col" style={{ gap: 6 }}>
              <div><div className="k-lbl">Median 24h</div><div className={`big-num ${cls(ag?.medianRet24h)}`} style={{ fontSize: 20 }}>{pct(ag?.medianRet24h)}</div></div>
              <div className="row" style={{ gap: 14 }}>
                <div><div className="k-lbl">Fear &amp; greed</div><b style={{ color: m?.sentiment ? (m.sentiment.value < 30 ? 'var(--dn)' : m.sentiment.value > 70 ? 'var(--up)' : '#fff') : undefined }}>{m?.sentiment ? `${m.sentiment.value} ${m.sentiment.label}` : '—'}</b></div>
                <div><div className="k-lbl">Dispersion</div><b>{pct(ag?.dispersion, 1, false)}</b></div>
              </div>
            </div>
          </div>
        </div>
        <div className="panel"><div className="ph"><span className="ttl">Market map</span><div className="sp"><span className="dim2">size cap · colour 24h</span></div></div><div style={{ flex: 1, minHeight: 0, position: 'relative' }}><Treemap /></div></div>
      </div>
    </div>
  );
}

/** Squarified treemap of 24h performance, sized by CoinGecko market cap. Font scales with the tile. */
export function Treemap() {
  const m = useStore((s) => s.market);
  const [box, setBox] = useState<{ w: number; h: number }>({ w: 300, h: 200 });
  const items = (m?.assets ?? EMPTY).filter((a: any) => ok(a.meta?.mcap)).map((a: any) => ({ a, v: a.meta.mcap as number })).sort((x: any, y: any) => y.v - x.v);
  const rects = squarify(items, 0, 0, box.w, box.h);
  return (
    <div style={{ position: 'absolute', inset: 0 }} ref={(el) => { if (el && (Math.abs(el.clientWidth - box.w) > 4 || Math.abs(el.clientHeight - box.h) > 4)) setBox({ w: el.clientWidth, h: el.clientHeight }); }}>
      {!items.length && <div className="empty">Market caps unavailable (CoinGecko). The map needs real market-cap weights and is not drawn without them.</div>}
      {rects.map(({ item, x, y, w, h }: any) => {
        const f = Math.max(9, Math.min(38, Math.min(w / 3.2, h / 2.6)));
        return (
          <div key={item.a.id} className="treemap-cell" style={{ left: x, top: y, width: w, height: h, background: color(item.a.ret24h) }} onClick={() => { select(`coinbase:${item.a.id}-USD`); goto('CHART'); }} title={`${item.a.name} · mcap ${usd(item.v)} · 24h ${pct(item.a.ret24h)}`}>
            <b style={{ fontSize: f }}>{item.a.id}</b>
            {w > 44 && h > 30 && <span className="tm-ch" style={{ fontSize: Math.max(9, f * 0.55) }}>{pct(item.a.ret24h)}</span>}
            {w > 110 && h > 70 && <span className="tm-sub">{usd(item.v, 1)}</span>}
          </div>
        );
      })}
    </div>
  );
}

export function HeatPage() {
  return (
    <div className="col" style={{ height: '100%', padding: 6, gap: 4, background: '#000' }}>
      <div style={{ flex: 1, minHeight: 0, position: 'relative' }}><Treemap /></div>
      <div className="note" style={{ padding: '2px 4px', textAlign: 'right' }}>Size: CoinGecko market cap · Colour: 24h return from Coinbase bars (±8% saturates) · click a tile to chart it</div>
    </div>
  );
}

function squarify(items: { v: number }[], x: number, y: number, w: number, h: number): any[] {
  const total = items.reduce((s, i) => s + i.v, 0);
  if (!items.length || total <= 0) return [];
  const out: any[] = [];
  let rest = items.map((i) => ({ item: i, area: (i.v / total) * w * h }));
  while (rest.length) {
    const short = Math.min(w, h);
    let row: typeof rest = [];
    let best = Infinity;
    for (const r of rest) {
      const test = [...row, r];
      const s = test.reduce((a, b) => a + b.area, 0);
      const worst = Math.max(...test.map((t) => Math.max((short * short * t.area) / (s * s), (s * s) / (short * short * t.area))));
      if (worst > best) break;
      best = worst; row = test;
    }
    const s = row.reduce((a, b) => a + b.area, 0);
    const thick = s / short;
    let off = 0;
    for (const r of row) {
      const len = r.area / thick;
      out.push(w >= h ? { item: r.item, x, y: y + off, w: thick, h: len } : { item: r.item, x: x + off, y, w: len, h: thick });
      off += len;
    }
    if (w >= h) { x += thick; w -= thick; } else { y += thick; h -= thick; }
    rest = rest.slice(row.length);
  }
  return out;
}

export function CapPage() {
  const m = useStore((s) => s.market);
  const sectors = useMemo(() => {
    const g: Record<string, { mcap: number; w24: number; w7: number; n: number; assets: string[] }> = {};
    for (const a of m?.assets ?? []) {
      const mc = a.meta?.mcap;
      if (!ok(mc) || !ok(a.ret24h)) continue;
      const s = (g[a.sector] ??= { mcap: 0, w24: 0, w7: 0, n: 0, assets: [] });
      s.mcap += mc; s.w24 += mc * a.ret24h; s.w7 += mc * ((a.meta?.change7d ?? 0) / 100); s.n++; s.assets.push(a.id);
    }
    return Object.entries(g).map(([k, v]) => ({ sector: k, mcap: v.mcap, r24: v.w24 / v.mcap, r7: v.w7 / v.mcap, n: v.n, assets: v.assets })).sort((a, b) => b.r24 - a.r24);
  }, [m]);
  const btc = m?.assets?.find((a: any) => a.id === 'BTC');
  const maxAbs = Math.max(0.01, ...sectors.map((s) => Math.abs(s.r24)));
  return (
    <div className="page">
      <Card title="Sector rotation — market-cap weighted (taxonomy sectors-v1)" right={<span className="dim2">relative to BTC 24h {pct(btc?.ret24h)}</span>}>
        <table className="t">
          <thead><tr><th>Sector</th><th>Assets</th><th className="r">Mkt cap</th><th className="r">24h</th><th className="r">vs BTC</th><th style={{ width: '30%' }}>24h relative strength</th><th className="r">7d</th></tr></thead>
          <tbody>
            {sectors.map((s) => (
              <tr key={s.sector}>
                <td className="amb">{s.sector}</td><td className="dim">{s.assets.join(' ')}</td><td className="r">{usd(s.mcap)}</td>
                <td className={`r ${cls(s.r24)}`}>{pct(s.r24)}</td><td className={`r ${cls(s.r24 - (btc?.ret24h ?? 0))}`}>{pct(s.r24 - (btc?.ret24h ?? 0))}</td>
                <td><div style={{ position: 'relative', height: 10, background: 'var(--bg3)' }}><div style={{ position: 'absolute', left: '50%', width: `${(Math.abs(s.r24) / maxAbs) * 50}%`, transform: s.r24 < 0 ? 'translateX(-100%)' : undefined, top: 0, bottom: 0, background: s.r24 >= 0 ? 'var(--up)' : 'var(--dn)' }} /></div></td>
                <td className={`r ${cls(s.r7)}`}>{pct(s.r7)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="note">Computed from 16 tracked assets only. Weights: CoinGecko market cap. 24h: Coinbase bars. 7d: CoinGecko. Stablecoin, ETF and on-chain flows are not available, so this shows relative price performance, not money flow.</div>
      </Card>
    </div>
  );
}

export function FundPage() {
  const m = useStore((s) => s.market);
  return (
    <div className="page">
      <Card title="Supply & valuation (CoinGecko)">
        <table className="t">
          <thead><tr><th>Asset</th><th>Chain / contract</th><th className="r">Rank</th><th className="r">Mkt cap</th><th className="r">FDV</th><th className="r">MC/FDV</th><th className="r">Circulating</th><th className="r">Total</th><th className="r">Max</th><th className="r">24h vol</th><th className="r">Vol/MC</th><th>As of</th></tr></thead>
          <tbody>
            {(m?.assets ?? []).map((a: any) => {
              const x = a.meta;
              return (
                <tr key={a.id}>
                  <td className="amb">{a.id}</td><td className="dim ell" style={{ maxWidth: 220 }} title={a.contract}>{a.chain}{a.contract ? ` · ${a.contract.slice(0, 8)}…` : ''}</td><td className="r">{x?.rank ?? '—'}</td>
                  <td className="r">{usd(x?.mcap)}</td><td className="r">{usd(x?.fdv)}</td><td className="r">{ok(x?.mcap) && ok(x?.fdv) ? pct(x.mcap / x.fdv, 1, false) : '—'}</td>
                  <td className="r">{num(x?.circulating, 0)}</td><td className="r">{num(x?.total, 0)}</td><td className="r">{x?.max ? num(x.max, 0) : '∞ / n.a.'}</td>
                  <td className="r">{usd(x?.vol24h)}</td><td className="r">{ok(x?.vol24h) && ok(x?.mcap) ? pct(x.vol24h / x.mcap, 2, false) : '—'}</td><td className="dim">{x ? `${ago(x.ts)} ago` : 'unavailable'}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </Card>
    </div>
  );
}

export function XvenPage() {
  const { data } = usePoll<any>('/xven', 2000);
  return (
    <div className="page">
      <Card title="Cross-venue monitor" right={<span className="dim2">deviation vs median of fresh venue prices (≤30s)</span>}>
        <table className="t">
          <thead><tr><th>Asset</th><th className="r">Median</th>{['Coinbase', 'Kraken', 'Binance.US'].map((v) => <th key={v} className="r" colSpan={3}>{v} · price / dev / spread</th>)}<th className="r">Perp mark</th><th className="r">Basis</th></tr></thead>
          <tbody>
            {data?.rows.map((r: any) => (
              <tr key={r.asset}>
                <td className="amb">{r.asset}</td><td className="r">{px(r.median)}</td>
                {r.venues.map((v: any) => (
                  <Fragment key={v.venue}>
                    <td className={`r ${v.age > 30000 ? 'warn' : ''}`} title={`${v.source} · age ${v.age ?? '—'}ms`}>{v.price ? px(v.price) : <span className="dim2">n/a</span>}</td>
                    <td className={`r ${Math.abs(v.devBps ?? 0) > 25 ? 'warn' : cls(v.devBps)}`}>{bps(v.devBps)}</td>
                    <td className="r dim">{bps(v.spreadBps, 2)}</td>
                  </Fragment>
                ))}
                <td className="r">{px(r.perp?.mark)}</td><td className={`r ${cls(r.perp?.basisBps)}`}>{bps(r.perp?.basisBps)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="note">Prices: mid of valid live book where available, else last trade (Binance.US has no book subscription). USD quote on every venue; no USDT/USDC mixing. Perp: Kraken Futures mark vs index.</div>
      </Card>
    </div>
  );
}

export function NewsPage() {
  const sel = useStore((s) => s.selected);
  const [asset, setAsset] = useState('');
  const { data } = usePoll<any>(`/news?limit=200${asset ? `&asset=${asset}` : ''}`, 60_000, [asset]);
  return (
    <div className="page">
      <Card title="News" right={<>
        <select value={asset} onChange={(e) => setAsset(e.target.value)}><option value="">all assets</option>{['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'ADA', 'AVAX', 'LINK', 'LTC', 'DOT', 'BCH', 'UNI', 'AAVE', 'XLM', 'ATOM', 'NEAR'].map((a) => <option key={a}>{a}</option>)}</select>
        <button onClick={() => setAsset(sel.split(':')[1].slice(0, -4).replace('/', ''))}>selected</button>
      </>}>
        <table className="t">
          <thead><tr><th>Published</th><th>Source</th><th>Cred</th><th>Event</th><th>Impact</th><th className="r">Sent.</th><th>Assets</th><th>Headline</th></tr></thead>
          <tbody>
            {data?.items.map((n: any) => (
              <tr key={n.id}>
                <td className="nowrap">{dUtc(n.published_at)}</td><td>{n.source}</td><td>{(n.credibility * 100).toFixed(0)}</td><td>{n.event_type}</td>
                <td><Badge s={n.impact === 'high' ? 'warn' : 'pending'}>{n.impact}</Badge></td><td className={`r ${cls(n.sentiment)}`}>{n.sentiment.toFixed(2)}</td>
                <td className="blue">{n.assets.join(' ')}</td>
                <td style={{ whiteSpace: 'normal', fontFamily: 'var(--sans)' }}><a href={n.url} target="_blank" rel="noopener noreferrer nofollow" style={{ color: 'var(--tx)' }}>{n.title}</a> {n.verification === 'unverified' && <Badge s="warn">rumor/unverified</Badge>}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="note">RSS feeds; text sanitized and treated as untrusted data. Sentiment is a transparent lexicon score (−1…1), not a model prediction. Credibility is a static per-publisher prior. Duplicates clustered by title similarity.</div>
        {data && <div className="note">Ingest stats: fetched {data.stats.fetched}, inserted {data.stats.inserted}, duplicates {data.stats.duplicates}, clustered {data.stats.clustered}{Object.keys(data.stats.feedErrors).length ? ` · feed errors: ${JSON.stringify(data.stats.feedErrors)}` : ''}</div>}
      </Card>
    </div>
  );
}
