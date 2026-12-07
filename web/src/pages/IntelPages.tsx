import { useMemo, useState } from 'react';
import { usePoll, useStore, select } from '../lib/store';
import { pct, num, tUtc, dUtc, ago, cls, ok, usd } from '../lib/fmt';
import { Card, Badge, KindBadge } from '../components/Layout';

export function RadarPage() {
  const intel = useStore((s) => s.intel);
  const findings = intel.filter((i) => i.type === 'scanner');
  const byKind = useMemo(() => findings.reduce((m: Record<string, number>, f) => ((m[f.meta?.kind] = (m[f.meta?.kind] ?? 0) + 1), m), {}), [findings]);
  return (
    <div className="page">
      <Card title="Opportunity scanner — rules scanner-v1" right={<span className="dim2">{Object.entries(byKind).map(([k, v]) => `${k} ${v}`).join(' · ') || 'no findings yet'}</span>} bodyStyle={{ padding: 0 }}>
        <table className="t">
          <thead><tr><th>Time</th><th>Asset</th><th>Finding</th><th>Severity</th><th className="r">Value</th><th className="r">Threshold</th><th>Detail</th></tr></thead>
          <tbody>
            {findings.length === 0 && <tr><td colSpan={7} className="dim2">No anomaly has crossed a threshold yet. The scanner fires only on measured conditions (15-min cooldown per asset and kind).</td></tr>}
            {findings.map((f) => (
              <tr key={f.id} onClick={() => select(`coinbase:${f.assets[0]}-USD`)} style={{ cursor: 'pointer' }}>
                <td>{tUtc(f.ts)}</td><td className="amb">{f.assets.join(' ')}</td><td>{f.meta?.kind}</td><td><Badge s={f.severity}>{f.severity}</Badge></td>
                <td className="r">{num(f.meta?.value, 3)}</td><td className="r dim">{num(f.meta?.threshold, 3)}</td><td className="ell" style={{ maxWidth: 520 }} title={f.body}>{f.title}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="note" style={{ padding: 6 }}>Rules: volume z &gt; 3, |5m move| &gt; 2.5×ATR, ATR expansion, 24h breakout/breakdown, cross-venue deviation &gt; 25 bp, |funding| &gt; 50% ann., |OI Δ1h| &gt; 5%, spread anomalies. All inputs are computed from live/official data; findings are computed facts, not predictions.</div>
      </Card>
    </div>
  );
}

export function RegimePage() {
  const { data } = usePoll<any>('/regimes', 15_000);
  const f = usePoll<any>('/features', 15_000).data;
  const tech = usePoll<any>('/tech', 30_000).data;
  const rows = Object.values(data?.regimes ?? {}) as any[];
  return (
    <div className="page">
      <Card title="Regime classification" right={<span className="dim2">{data?.method}</span>} bodyStyle={{ padding: 0 }}>
        <table className="t">
          <thead><tr><th>Asset</th><th>Trend</th><th>Volatility</th><th>Liquidity</th><th>Forced liq.</th><th className="r">Conf.</th><th className="r">ADX 1h</th><th className="r">EMA50 slope</th><th className="r">RV1h / RV24h</th><th>MTF 5m/15m/1h</th><th>Levels (S / R)</th><th>Data</th></tr></thead>
          <tbody>
            {rows.map((r) => {
              const x = f?.features?.[r.asset], t = tech?.tech?.[r.asset];
              return (
                <tr key={r.asset} onClick={() => select(`coinbase:${r.asset}-USD`)} style={{ cursor: 'pointer' }}>
                  <td className="amb">{r.asset}</td>
                  <td className={r.trend === 'trending_up' ? 'up' : r.trend === 'trending_down' ? 'dn' : ''}>{r.trend}</td>
                  <td className={r.vol === 'elevated' ? 'warn' : ''}>{r.vol}</td><td>{r.liquidity}</td><td>{r.forcedLiquidations ? <span className="warn">yes</span> : 'no'}</td>
                  <td className="r">{(r.confidence * 100).toFixed(0)}%</td>
                  <td className="r">{num(x?.adx1h, 1)}</td><td className={`r ${cls(x?.emaSlope1h)}`}>{pct(x?.emaSlope1h, 3)}</td>
                  <td className="r">{pct(x?.rv1h, 0, false)} / {pct(x?.rv24h, 0, false)}</td>
                  <td>{t ? `${t.trend5m}/${t.trend15m}/${t.trend1h}` : '—'} {t?.aligned !== 'mixed' && t ? <Badge s={t.aligned === 'up' ? 'ok' : 'fail'}>{t.aligned}</Badge> : null}</td>
                  <td className="dim">{t ? `${t.supports.slice(0, 2).map((v: number) => v.toPrecision(6)).join(', ')} / ${t.resistances.slice(0, 2).map((v: number) => v.toPrecision(6)).join(', ')}` : '—'}</td>
                  <td><Badge s={x?.quality === 'ok' ? 'ok' : x?.quality === 'degraded' ? 'warn' : 'fail'}>{x?.quality ?? '—'}</Badge></td>
                </tr>
              );
            })}
          </tbody>
        </table>
        <div className="note" style={{ padding: 6 }}>Confidence reflects data coverage, not a probability. Hysteresis: a new regime must persist for 3 consecutive evaluations before it is adopted. Levels: 1h swing pivots (A04 technical).</div>
      </Card>
      <Card title="Technical hypotheses (A04, deterministic)" style={{ marginTop: 8 }} bodyStyle={{ padding: 0 }}>
        <table className="t"><thead><tr><th>Asset</th><th>Hypothesis</th><th>Invalidation</th><th>As of</th></tr></thead>
          <tbody>{Object.values(tech?.tech ?? {}).map((t: any) => <tr key={t.asset}><td className="amb">{t.asset}</td><td style={{ whiteSpace: 'normal' }}>{t.hypothesis}</td><td className="dim" style={{ whiteSpace: 'normal' }}>{t.invalidation}</td><td>{ago(t.asOf)} ago</td></tr>)}</tbody>
        </table>
      </Card>
    </div>
  );
}

export function MemPage() {
  const [q, setQ] = useState('');
  const [asset, setAsset] = useState('');
  const [submitted, setSubmitted] = useState('');
  const { data } = usePoll<any>(`/memory/search?q=${encodeURIComponent(submitted)}${asset ? `&asset=${asset}` : ''}&limit=150`, 0, [submitted, asset]);
  const stats = usePoll<any>('/memory/stats', 30_000).data;
  return (
    <div className="page">
      <Card title="Institutional memory" right={<span className="dim2">{stats ? `${stats.total} records · ${stats.labelled} with observed outcomes · ${stats.byKind.map((k: any) => `${k.kind} ${k.n}`).join(' · ')}` : ''}</span>}>
        <div className="row" style={{ marginBottom: 6 }}>
          <input style={{ width: 360 }} placeholder="full-text search (FTS5)…" value={q} onChange={(e) => setQ(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && setSubmitted(q)} />
          <input style={{ width: 80 }} placeholder="asset" value={asset} onChange={(e) => setAsset(e.target.value.toUpperCase())} />
          <button onClick={() => setSubmitted(q)}>search</button>
        </div>
        <table className="t">
          <thead><tr><th>Time</th><th>Kind</th><th>Asset</th><th>Agent</th><th>Source</th><th>Content</th><th>Outcome (1h fwd)</th></tr></thead>
          <tbody>
            {data?.results.map((r: any) => (
              <tr key={r.id}>
                <td className="nowrap">{dUtc(r.ts)}</td><td><Badge s={r.kind === 'fact' || r.kind === 'computed' ? 'ok' : 'warn'}>{r.kind}</Badge></td><td className="amb">{r.asset ?? ''}</td><td>{r.agent}</td><td className="dim">{r.source}</td>
                <td style={{ whiteSpace: 'normal' }}>{r.content}</td><td className={cls(r.outcome?.ret1h)}>{r.outcome ? pct(r.outcome.ret1h) : <span className="dim2">pending</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="note">Inferences and opinions are never promoted to facts. Outcomes are labelled from Coinbase official 5m bars once the 1h window has fully elapsed.</div>
      </Card>
    </div>
  );
}

export function OraclePage() {
  const sel = useStore((s) => s.selected);
  const asset = (sel.split(':')[1] ?? 'BTC-USD').replace(/[-/].*$/, '').replace(/USD$/, '');
  const { data, err } = usePoll<any>(`/memory/similar?asset=${asset}&k=25`, 60_000, [asset]);
  const rets = (data?.neighbors ?? []).map((n: any) => n.outcome.ret1h).filter(ok).sort((a: number, b: number) => a - b);
  const q = (p: number) => (rets.length ? rets[Math.min(rets.length - 1, Math.floor(p * rets.length))] : NaN);
  return (
    <div className="page">
      <Card title={`Analog outcomes — ${asset}`} right={<span className="dim2">point-in-time similarity over standardized features; only states with known outcomes</span>}>
        {err && <div className="empty">{err}</div>}
        {data && !data.neighbors.length && <div className="empty">{data.note ?? 'Insufficient labelled history.'} AXON records a state snapshot every 5 minutes per asset and labels its 1-hour forward return once that hour has passed, so this sample grows while the server runs.</div>}
        {rets.length > 0 && (
          <>
            <div className="row" style={{ alignItems: 'stretch', marginBottom: 8 }}>
              <div className="stat"><span className="k">Analogs</span><span className="v">{rets.length}</span><span className="dim2">of {data.n} labelled</span></div>
              <div className="stat"><span className="k">P10 / P50 / P90 (1h)</span><span className="v">{pct(q(0.1))} / {pct(q(0.5))} / {pct(q(0.9))}</span></div>
              <div className="stat"><span className="k">Share positive</span><span className="v">{pct(rets.filter((r: number) => r > 0).length / rets.length, 0, false)}</span></div>
              {data.stats && <div className="stat"><span className="k">Baseline (all labelled)</span><span className="v">{pct(data.stats.baselineMeanRet1h)} mean · {pct(data.stats.baselinePctPositive, 0, false)} pos.</span><span className="dim2">compare before reading anything into analogs</span></div>}
            </div>
            <table className="t">
              <thead><tr><th>State time</th><th className="r">Distance</th><th className="r">1h fwd return</th></tr></thead>
              <tbody>{data.neighbors.map((n: any) => <tr key={n.id}><td>{dUtc(n.ts)}</td><td className="r">{num(n.distance, 3)}</td><td className={`r ${cls(n.outcome.ret1h)}`}>{pct(n.outcome.ret1h)}</td></tr>)}</tbody>
            </table>
          </>
        )}
        <div className="note">This is an empirical description of what followed similar recorded states — not a forecast, probability or recommendation. Small samples are noisy; overlapping windows are not independent.</div>
      </Card>
    </div>
  );
}

export function SysPage() {
  const { data: sys } = usePoll<any>('/system', 5000);
  const { data: h } = usePoll<any>('/health', 3000);
  const { data: logs } = usePoll<any>('/logs?n=200', 5000);
  const { data: audit } = usePoll<any>('/audit?limit=100', 10_000);
  return (
    <div className="grid" style={{ gridTemplateColumns: '1.2fr 1fr', gridTemplateRows: 'auto 1fr', height: '100%', padding: 6 }}>
      <Card title="Data sources" bodyStyle={{ padding: 0 }}>
        <table className="t">
          <thead><tr><th>Source</th><th>Status</th><th className="r">msg/s</th><th className="r">lag p50</th><th className="r">lag p95</th><th className="r">Reconn.</th><th className="r">Gaps</th><th>Last msg</th><th>Last error</th><th>Note</th></tr></thead>
          <tbody>{h?.sources.map((s: any) => <tr key={s.source}><td className="amb">{s.source}</td><td><Badge s={s.status}>{s.status}</Badge></td><td className="r">{s.msgPerSec}</td><td className="r">{s.lagP50 ?? '—'}</td><td className="r">{s.lagP95 ?? '—'}</td><td className="r">{s.reconnects}</td><td className="r">{s.gaps}</td><td>{ago(s.lastMessageAt)}</td><td className="dn">{s.lastError ?? ''}</td><td className="dim ell" style={{ maxWidth: 300 }} title={s.note}>{s.note}</td></tr>)}</tbody>
        </table>
      </Card>
      <Card title="System">
        {sys && <div className="kv">
          <span>Mode</span><span><Badge s="paper">{sys.mode}</Badge></span>
          <span>Live trading</span><span className="dn">{sys.live.reason}</span>
          <span>Uptime</span><span>{ago(Date.now() - sys.uptimeMs)}</span>
          <span>LLM</span><span>{sys.llm.status === 'ready' ? `ready · ${sys.llm.model} · ${sys.llmUsage.calls} calls` : sys.llm.reason}</span>
          <span>Paper fill model</span><span>{sys.paper.fillModel}; latency {sys.paper.latencyMs}ms; taker fee {(sys.paper.takerFee * 100).toFixed(2)}% ({sys.paper.takerFeeNote})</span>
          <span>Kraken book CRC</span><span>{sys.krakenBook.checksumOk} ok · {sys.krakenBook.checksumFail} fail · {sys.krakenBook.resyncs} resyncs</span>
          <span>Bar loop</span><span>{sys.bars.fetches} fetches · {sys.bars.failures} failures · {sys.bars.lastCycle ? `last cycle ${ago(sys.bars.lastCycle)} ago` : 'first refresh cycle pending'}</span>
          <span>Research</span><span>{sys.research.runs} runs · {sys.research.failures} failures · last {Math.round(sys.research.lastMs)}ms</span>
          <span>HTTP</span><span>{sys.http.requests} requests · {sys.http.errors} errors · {sys.http.rateLimited} rate-limited</span>
        </div>}
      </Card>
      <Card title="Logs" bodyStyle={{ padding: 0 }}>
        <table className="t" style={{ fontSize: 10.5 }}><tbody>{logs?.lines.slice().reverse().map((l: any, i: number) => <tr key={i}><td className="dim">{tUtc(l.ts)}</td><td className={l.level === 'error' ? 'dn' : l.level === 'warn' ? 'warn' : 'dim'}>{l.level}</td><td className="amb">{l.scope}</td><td style={{ whiteSpace: 'normal' }}>{l.msg}</td></tr>)}</tbody></table>
      </Card>
      <Card title="Audit trail" bodyStyle={{ padding: 0 }}>
        <table className="t" style={{ fontSize: 10.5 }}><tbody>{audit?.items.map((a: any) => <tr key={a.id}><td className="dim">{dUtc(a.ts)}</td><td className="amb">{a.actor}</td><td>{a.action}</td><td className="dim ell" style={{ maxWidth: 360 }} title={JSON.stringify(a.detail)}>{JSON.stringify(a.detail)}</td></tr>)}</tbody></table>
      </Card>
    </div>
  );
}

void KindBadge; void usd;
