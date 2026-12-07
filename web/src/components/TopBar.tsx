// Top market bar: live prices, global metrics, sentiment, funding, liquidations, volatility, connectivity, AI, UTC clock.
import { useEffect, useRef, useState } from 'react';
import { useStore, usePoll } from '../lib/store';
import { px, pct, usd, cls, num, ok } from '../lib/fmt';

function Px({ id, label }: { id: string; label: string }) {
  const t = useStore((s) => s.tickers[id]);
  const prev = useRef<number | null>(null);
  const [fl, setFl] = useState('');
  useEffect(() => {
    if (t?.last && prev.current && t.last !== prev.current) { setFl(t.last > prev.current ? 'flash-up' : 'flash-dn'); const x = setTimeout(() => setFl(''), 600); prev.current = t.last; return () => clearTimeout(x); }
    prev.current = t?.last ?? null;
  }, [t?.last]);
  const ch = t?.last && t.open24h ? t.last / t.open24h - 1 : null;
  const stale = t && Date.now() - t.ts > 15_000;
  return (
    <div className={`tb-item ${fl}`} title={`${t?.source ?? 'no data'}${stale ? ' — STALE' : ''}`}>
      <span className="amb">{label}</span>
      <span className={stale ? 'warn' : ''}>{px(t?.last)}</span>
      <span className={cls(ch)}>{pct(ch)}</span>
    </div>
  );
}

export function TopBar() {
  const m = useStore((s) => s.market);
  const health = useStore((s) => s.health);
  const ws = useStore((s) => s.wsConnected);
  const killed = useStore((s) => s.killed);
  const sys = usePoll<any>('/system', 30_000).data;
  const llm = sys?.llm;
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  const g = m?.global, agg = m?.aggregates, sent = m?.sentiment;
  const live = health.filter((h: any) => h.status === 'live').length;
  const bad = health.filter((h: any) => ['stale', 'offline'].includes(h.status));
  return (
    <div className="topbar">
      <div className="logo">AXON</div>
      <div className="tb-mid">
      <Px id="coinbase:BTC-USD" label="BTC" />
      <Px id="coinbase:ETH-USD" label="ETH" />
      <Px id="coinbase:SOL-USD" label="SOL" />
      <div className="tb-item" title={g ? `${g.source}` : 'CoinGecko unavailable'}><span className="k">MCAP</span>{usd(g?.totalMcapUsd)}<span className={cls(g?.mcapChange24h)}>{ok(g?.mcapChange24h) ? pct(g.mcapChange24h / 100) : ''}</span></div>
      <div className="tb-item"><span className="k">DOM</span>BTC {num(g?.btcDominance, 1)}% · ETH {num(g?.ethDominance, 1)}%</div>
      <div className="tb-item"><span className="k">24H VOL</span>{usd(g?.totalVolUsd)}</div>
      <div className="tb-item" title={sent ? `${sent.source}` : 'unavailable'}><span className="k">F&amp;G</span><span className={sent ? (sent.value < 30 ? 'dn' : sent.value > 70 ? 'up' : '') : ''}>{sent ? `${sent.value} ${sent.label}` : '—'}</span></div>
      <div className="tb-item" title="Mean annualized funding across Kraken Futures PF_ perpetuals"><span className="k">FUND</span><span className={cls(agg?.avgFundingAnn)}>{ok(agg?.avgFundingAnn) ? pct(agg.avgFundingAnn, 1) : '—'}</span></div>
      <div className="tb-item" title="Kraken Futures liquidation prints observed since server start"><span className="k">LIQ 15M</span>{usd(agg?.liq15mUsd, 1)}</div>
      <div className="tb-item" title="BTC 24h realized volatility (annualized) from Coinbase bars"><span className="k">BTC RV</span>{ok(agg?.btcRv24h) ? pct(agg.btcRv24h, 0, false) : '—'}</div>
      <div className="tb-item"><span className="k">BREADTH</span>{agg ? `${agg.breadthUp24h}/${agg.n}` : '—'}</div>
      </div>
      <div className="tb-right">
        {killed && <div className="tb-item" style={{ background: 'var(--crit)', color: '#000', fontWeight: 800 }}>KILL SWITCH</div>}
        <div className="tb-item"><span className="b paper">PAPER</span></div>
        <div className="tb-item" title={health.map((h: any) => `${h.source}: ${h.status}`).join('\n')}><span className={`dot ${ws ? (bad.length ? 'stale' : 'live') : 'offline'}`} /> FEEDS {live}/{health.length}</div>
        <div className="tb-item" title={llm ? (llm.status === 'ready' ? `LLM brief synthesis: ${llm.model}. Agents remain deterministic.` : llm.reason) : 'unknown'}><span className="k">AI</span><span className={llm?.status === 'ready' ? 'up' : 'dim'}>{llm?.status === 'ready' ? 'LLM+DET' : 'DET ONLY'}</span></div>
        <div className="tb-item amb">{new Date(now).toISOString().slice(11, 19)} UTC</div>
      </div>
    </div>
  );
}
