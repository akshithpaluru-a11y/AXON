import { useMemo, useState } from 'react';
import { usePoll, useStore, useDemo } from '../lib/store';
import { post } from '../lib/api';
import { px, pct, usd, cls, num, tUtc, dUtc, bps, sym, qty, ok } from '../lib/fmt';
import { Card, Badge, OrderBadge, OrderType } from '../components/Layout';
import { MiniChart } from '../components/MiniChart';
import { AlpacaPanel } from '../components/AlpacaPanel';

export function ExecPage() {
  const tick = useStore((s) => s.ordersTick);
  const { data } = usePoll<any>('/paper/orders?limit=300', 5000, [tick]);
  const [open, setOpen] = useState<string | null>(null);
  const detail = usePoll<any>(open ? `/paper/orders/${open}` : null, 0, [open]).data;
  const acct = usePoll<any>('/paper/account', 5000, [tick]).data;
  const fills = (data?.items ?? []).filter((o: any) => o.status === 'filled' && o.intent === 'entry');
  const slip = fills.map((o: any) => o.slippage_bps).filter(ok);
  const lat = fills.map((o: any) => o.latency_ms).filter(ok).sort((a: number, b: number) => a - b);
  return (
    <div className="grid" style={{ gridTemplateColumns: '1fr 360px', gridTemplateRows: 'minmax(0, 1fr) auto', height: '100%', padding: 6 }}>
      <Card title="Paper execution" right={<span className="dim2">{fills.length} entry fills · avg slippage {slip.length ? bps(slip.reduce((a: number, b: number) => a + b, 0) / slip.length) : '—'} · latency p50 {lat.length ? `${lat[Math.floor(lat.length / 2)]}ms` : '—'}</span>} bodyStyle={{ padding: 0 }}>
        {acct && <div className="dim2" style={{ padding: '4px 8px', borderBottom: '1px solid var(--line)' }}>
          Entries: <span className="blue">{acct.orderStyle === 'limit' ? 'LIMIT, post-only at the bid; take-profit rests' : 'MARKET'}</span> · fees maker {pct(acct.makerFee, 2, false)} / taker {pct(acct.takerFee, 2, false)} (assumed) · {acct.working.length} resting order{acct.working.length === 1 ? '' : 's'}
        </div>}
        <table className="t">
          <thead><tr><th>Time</th><th>Client id</th><th>Instrument</th><th>Side</th><th>Intent</th><th>Type</th><th className="r">Qty</th><th className="r">Ref</th><th className="r">Avg</th><th className="r">Slip</th><th className="r">Fees</th><th>Status</th></tr></thead>
          <tbody>
            {data?.items.length === 0 && <tr><td colSpan={12} className="dim2">No orders yet.</td></tr>}
            {data?.items.map((o: any) => (
              <tr key={o.id} onClick={() => setOpen(o.id)} className={open === o.id ? 'sel' : ''} style={{ cursor: 'pointer' }}>
                <td>{tUtc(o.ts)}</td><td className="dim" title={o.client_order_id}>{o.client_order_id.length > 14 ? `${o.client_order_id.slice(0, 13)}…` : o.client_order_id}</td><td className="amb">{sym(o.instrument)}</td><td className={o.side === 'buy' ? 'up' : 'dn'}>{o.side}</td><td>{o.intent}</td><td><OrderType o={o} /></td>
                <td className="r">{qty(o.qty)}</td><td className="r dim">{px(o.ref_price)}</td><td className="r">{px(o.avg_price)}</td><td className="r">{bps(o.slippage_bps)}</td><td className="r">{usd(o.fees)}</td>
                <td><OrderBadge status={o.status} /></td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      <Card title="Order lifecycle">
        {!detail ? <div className="empty">Select an order to see its state transitions, fills and the risk decision.</div> : (
          <div style={{ fontSize: 11.5 }}>
            <div className="kv">
              <span>Rationale</span><span style={{ whiteSpace: 'normal' }}>{detail.order.rationale}</span>
              <span>Invalidation</span><span>{detail.order.invalidation ?? '—'}</span>
              <span>Stop / target</span><span>{px(detail.order.stop)} / {px(detail.order.take_profit)}</span>
              <span>Confidence</span><span>{num(detail.order.confidence, 2)} (orchestrator score / 100)</span>
            </div>
            <div className="dim2" style={{ marginTop: 8 }}>State machine</div>
            {detail.events.map((e: any) => <div key={e.id}>{new Date(e.ts).toISOString().slice(11, 23)} {e.from_status ?? '∅'} → <b>{e.to_status}</b> <span className="dim">{e.detail}</span></div>)}
            <div className="dim2" style={{ marginTop: 8 }}>Fills</div>
            {detail.fills.length ? detail.fills.map((f: any) => <div key={f.id}>{px(f.price)} × {qty(f.qty)} · fee {usd(f.fee)} · book age {f.ts - f.book_ts}ms</div>) : <div className="dim2">none</div>}
            {detail.risk && <>
              <div className="dim2" style={{ marginTop: 8 }}>Risk decision (policy v{detail.risk.policy_version})</div>
              {detail.risk.checks.map((c: any) => <div key={c.name} className={c.pass ? '' : 'dn'}>{c.pass ? '✓' : '✗'} {c.name} <span className="dim">{c.detail}</span></div>)}
            </>}
          </div>
        )}
      </Card>
      <div style={{ gridColumn: '1 / -1', minWidth: 0 }}><AlpacaPanel /></div>
    </div>
  );
}

export function RiskPage() {
  const tick = useStore((s) => s.ordersTick);
  const demo = useDemo();
  const { data, reload } = usePoll<any>('/risk', 4000, [tick]);
  const [edit, setEdit] = useState<Record<string, string>>({});
  const [note, setNote] = useState('');
  const [msg, setMsg] = useState<string | null>(null);
  if (!data) return <div className="empty">loading…</div>;
  const a = data.account, p = data.policy;
  const util = [
    ['Drawdown', a.drawdown, p.maxDrawdownPct], ['Gross exposure', a.grossPct, p.maxGrossExposurePct],
    ['Daily loss', a.dailyLoss, p.maxDailyLossPct],
  ] as const;
  const save = async () => {
    const patch: Record<string, number> = {};
    for (const [k, v] of Object.entries(edit)) if (v !== '') patch[k] = Number(v);
    try { await post('/risk/policy', { patch, note }); setEdit({}); setNote(''); setMsg('Policy updated (new version recorded in audit trail).'); reload(); } catch (e) { setMsg((e as Error).message); }
  };
  return (
    <div className="grid" style={{ gridTemplateColumns: '1fr 1fr', gridTemplateRows: 'auto 1fr', height: '100%', padding: 6 }}>
      <Card title="Account & limits" right={<>{data.killed ? <Badge s="fail">KILL SWITCH ON</Badge> : demo ? <Badge s="idle">no trades on this demo</Badge> : <Badge s="ok">trading allowed</Badge>}<button className={data.killed ? 'on' : 'danger'} onClick={() => void post('/risk/kill', { on: !data.killed }).then(reload)}>{data.killed ? 'release' : 'engage kill'}</button><button className="danger" onClick={() => { if (confirm('Flatten all paper positions?')) void post('/risk/flatten').then(reload); }}>flatten all</button></>}>
        <div className="row" style={{ alignItems: 'stretch' }}>
          <div className="stat"><span className="k">Equity</span><span className="v">{usd(a.equity)}</span></div>
          <div className="stat"><span className="k">Peak</span><span className="v">{usd(a.peak)}</span></div>
          <div className="stat"><span className="k">Exposure</span><span className="v">{usd(a.exposure)}</span></div>
          <div className="stat"><span className="k">Unrealized</span><span className={`v ${cls(a.unrealized)}`}>{usd(a.unrealized)}</span></div>
          <div className="stat"><span className="k">Realized</span><span className={`v ${cls(a.realized)}`}>{usd(a.realized)}</span></div>
        </div>
        {util.map(([k, v, lim]) => (
          <div key={k} className="row" style={{ marginTop: 6 }}><span style={{ width: 110 }} className="dim">{k}</span><div className="bar grow"><i style={{ width: `${Math.min(100, (v / lim) * 100)}%`, background: v / lim > 0.8 ? 'var(--dn)' : 'var(--amber)' }} /></div><span style={{ width: 130 }} className="r">{pct(v)} / {pct(lim, 1, false)}</span></div>
        ))}
        <div className="note">Rejections by check (24h): {Object.entries(data.rejectionsByCheck).map(([k, v]) => `${k} ${v}`).join(' · ') || 'none'}</div>
      </Card>
      <Card title={`Risk policy v${data.policyVersion}`} right={<span className="dim2">deterministic gate · fails closed · no agent can change it</span>}>
        <table className="t">
          <thead><tr><th>Parameter</th><th className="r">Current</th><th className="r">Default</th><th>New value</th></tr></thead>
          <tbody>{Object.entries(p).map(([k, v]) => <tr key={k}><td>{k}</td><td className="r">{String(v)}</td><td className="r dim">{String(data.defaults[k])}</td><td><input style={{ width: 90 }} value={edit[k] ?? ''} onChange={(e) => setEdit({ ...edit, [k]: e.target.value })} /></td></tr>)}</tbody>
        </table>
        <div className="row" style={{ marginTop: 6 }}><input className="grow" placeholder="reason for change (audited)" value={note} onChange={(e) => setNote(e.target.value)} /><button disabled={!Object.values(edit).some((v) => v !== '') || !note} onClick={save}>save new version</button></div>
        {msg && <div className="note">{msg}</div>}
      </Card>
      <Card title="Recent gate decisions" bodyStyle={{ padding: 0 }}>
        <table className="t"><thead><tr><th>Time</th><th>Result</th><th>Checks</th></tr></thead>
          <tbody>{data.decisions.map((d: any) => <tr key={d.id}><td>{tUtc(d.ts)}</td><td><Badge s={d.approved ? 'ok' : 'rejected'}>{d.approved ? 'approved' : 'rejected'}</Badge></td><td style={{ whiteSpace: 'normal' }}>{d.checks.map((c: any) => <span key={c.name} className={c.pass ? 'dim2' : 'dn'} title={c.detail}>{c.pass ? '✓' : '✗'}{c.name} </span>)}</td></tr>)}
            {data.decisions.length === 0 && <tr><td colSpan={3} className="dim2">No order intents evaluated yet.</td></tr>}</tbody>
        </table>
      </Card>
      <Card title="Policy history" bodyStyle={{ padding: 0 }}>
        <table className="t"><thead><tr><th>Version</th><th>Time</th><th>By</th><th>Note</th></tr></thead><tbody>{data.history.map((h: any) => <tr key={h.version}><td>v{h.version}</td><td>{dUtc(h.ts)}</td><td>{h.changed_by}</td><td>{h.note}</td></tr>)}</tbody></table>
      </Card>
    </div>
  );
}

export function PortPage() {
  const tick = useStore((s) => s.ordersTick);
  const perf = usePoll<any>('/paper/performance', 10_000, [tick]).data;
  const eq = usePoll<any>('/paper/equity?hours=168', 60_000, [tick]).data;
  const series = useMemo(() => eq?.items.length ? [{ name: 'equity', type: 'area' as const, data: eq.items.map((r: any) => ({ t: r.ts, v: r.equity })) }] : [], [eq]);
  return (
    <div className="grid" style={{ gridTemplateColumns: '1fr 1fr', gridTemplateRows: 'auto 1fr', height: '100%', padding: 6 }}>
      <Card title="Paper performance" style={{ gridColumn: 'span 2' }}>
        {perf && <div className="row wrap" style={{ alignItems: 'stretch' }}>
          {[
            ['Closed trades', perf.trades], ['Win rate', pct(perf.winRate, 1, false)], ['Profit factor', num(perf.profitFactor, 2)], ['Expectancy', usd(perf.expectancy)],
            ['Avg win', usd(perf.avgWin)], ['Avg loss', usd(perf.avgLoss)], ['Max DD', pct(perf.maxDrawdown, 2, false)], ['Fees paid', usd(perf.fees)],
            ['Avg hold', perf.avgHoldMin ? `${perf.avgHoldMin.toFixed(0)}m` : '—'], ['Entries 24h', perf.trades24h], ['Trades/hour (24h)', num(perf.tradesPerHour24h, 2)],
          ].map(([k, v]) => <div key={k as string} className="stat"><span className="k">{k}</span><span className="v">{v as any}</span></div>)}
        </div>}
        <div className="note">{perf?.target} Paper results use simulated fills against the live book with assumed fees; they are not evidence of live profitability.</div>
      </Card>
      <Card title="Equity curve (1-min snapshots)">{series.length ? <MiniChart series={series} /> : <div className="empty">Equity snapshots accumulate every minute while the server runs.</div>}</Card>
      <Card title="By strategy / exit reason" bodyStyle={{ padding: 0 }}>
        <table className="t"><thead><tr><th>Strategy</th><th className="r">Trades</th><th className="r">Win</th><th className="r">PF</th><th className="r">Expectancy</th></tr></thead>
          <tbody>{Object.entries(perf?.byStrategy ?? {}).map(([k, s]: any) => <tr key={k}><td className="amb">{k}</td><td className="r">{s.trades}</td><td className="r">{pct(s.winRate, 0, false)}</td><td className="r">{num(s.profitFactor, 2)}</td><td className={`r ${cls(s.expectancy)}`}>{usd(s.expectancy)}</td></tr>)}
            {!Object.keys(perf?.byStrategy ?? {}).length && <tr><td colSpan={5} className="dim2">No closed paper trades yet.</td></tr>}</tbody>
        </table>
        <div style={{ padding: 6 }} className="dim">Exit reasons: {Object.entries(perf?.exitReasons ?? {}).map(([k, v]) => `${k} ${v}`).join(' · ') || '—'}</div>
      </Card>
    </div>
  );
}

export function LabPage() {
  const strategies = usePoll<any>('/strategies', 30_000).data;
  const bts = usePoll<any>('/research/backtests?limit=60', 15_000).data;
  const props = usePoll<any>('/research/proposals', 15_000);
  const [form, setForm] = useState({ strategyId: 'trend_pullback', asset: 'BTC', days: 14, kind: 'backtest', orderStyle: 'limit' });
  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);
  const [openBt, setOpenBt] = useState<string | null>(null);
  const bt = usePoll<any>(openBt ? `/research/backtests/${openBt}` : null, 0, [openBt]).data;
  const run = async () => {
    setRunning(true); setErr(null); setResult(null);
    try { setResult(await post(`/research/${form.kind}`, { strategyId: form.strategyId, asset: form.asset, days: form.days, orderStyle: form.orderStyle })); } catch (e) { setErr((e as Error).message); } finally { setRunning(false); }
  };
  const shown = result ?? (bt ? { result: bt.result, bars: null, instrument: bt.instrument, kind: bt.kind } : null);
  return (
    <div className="grid" style={{ gridTemplateColumns: '430px 1fr', gridTemplateRows: 'auto 1fr', height: '100%', padding: 6 }}>
      <Card title="Run research (sandboxed worker)">
        <div className="row wrap">
          <select value={form.strategyId} onChange={(e) => setForm({ ...form, strategyId: e.target.value })}>{strategies?.items.map((s: any) => <option key={s.id} value={s.id}>{s.id}</option>)}</select>
          <select value={form.asset} onChange={(e) => setForm({ ...form, asset: e.target.value })}>{['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'ADA', 'AVAX', 'LINK', 'LTC'].map((a) => <option key={a}>{a}</option>)}</select>
          <select value={form.days} onChange={(e) => setForm({ ...form, days: Number(e.target.value) })}>{[7, 14, 30].map((d) => <option key={d} value={d}>{d}d 5m</option>)}</select>
          <select value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}><option value="backtest">backtest (current params)</option><option value="walkforward">walk-forward (grid, 4 folds)</option></select>
          <select value={form.orderStyle} onChange={(e) => setForm({ ...form, orderStyle: e.target.value })} title="Entry style to simulate"><option value="limit">limit entry</option><option value="market">market entry</option></select>
          <button className="on" disabled={running} onClick={run}>{running ? 'running…' : 'run'}</button>
        </div>
        {err && <div className="dn" style={{ marginTop: 6 }}>{err}</div>}
        <div className="note">Market entry: next bar open + 3 bp slippage, taker fee. Limit entry: rests at the signal close for one bar and fills only if price trades below it (a touch is not a fill), maker fee; unfilled orders count as missed. Take-profit fills as maker only on a trade-through; stops and time stops pay taker + slippage. Stop assumed first when stop and target share a bar; sizing mirrors the live risk rule. Historical results do not guarantee future performance.</div>
        <div className="dim2" style={{ marginTop: 6 }}>Strategies</div>
        <table className="t" style={{ fontSize: 10.5 }}><tbody>{strategies?.items.map((s: any) => <tr key={s.id}><td className="amb">{s.id}@{s.version}</td><td>{s.stage}</td><td className="dim">{s.approved_modes.join(',') || 'not approved'}</td><td className="dim ell" style={{ maxWidth: 160 }} title={JSON.stringify(s.params)}>{JSON.stringify(s.params)}</td></tr>)}</tbody></table>
      </Card>
      <Card title="Result" bodyStyle={{ padding: 6 }}>
        {!shown ? <div className="empty">Run a backtest or open a saved one.</div> : shown.result?.folds ? <WalkForward r={shown.result} /> : <BacktestView r={shown.result} />}
      </Card>
      <Card title="Parameter proposals (require human approval)" bodyStyle={{ padding: 0 }}>
        <table className="t" style={{ fontSize: 10.5 }}><tbody>
          {props.data?.items.length === 0 && <tr><td className="dim2">No proposals. A08 proposes only when walk-forward out-of-sample results clear minimum evidence thresholds.</td></tr>}
          {props.data?.items.map((p: any) => <tr key={p.id}><td>{dUtc(p.ts)}</td><td className="amb">{p.strategy_id}</td><td className="dim ell" style={{ maxWidth: 140 }} title={JSON.stringify(p.params)}>{JSON.stringify(p.params)}</td><td title={JSON.stringify(p.evidence?.oos)}>OOS {p.evidence?.oos?.trades} tr · PF {num(p.evidence?.oos?.profitFactor, 2)}</td>
            <td>{p.status === 'pending' ? <><button onClick={() => void post(`/research/proposals/${p.id}/approve`, { note: 'approved in LAB' }).then(props.reload)}>approve</button><button className="danger" onClick={() => void post(`/research/proposals/${p.id}/reject`, { note: 'rejected in LAB' }).then(props.reload)}>reject</button></> : <Badge s={p.status === 'approved' ? 'ok' : 'rejected'}>{p.status}</Badge>}</td></tr>)}
        </tbody></table>
      </Card>
      <Card title="Saved runs" bodyStyle={{ padding: 0 }}>
        <table className="t"><thead><tr><th>Time</th><th>Kind</th><th>Strategy</th><th>Instrument</th><th>Range</th><th>Config</th></tr></thead>
          <tbody>{bts?.items.map((b: any) => <tr key={b.id} onClick={() => { setResult(null); setOpenBt(b.id); }} className={openBt === b.id ? 'sel' : ''} style={{ cursor: 'pointer' }}><td>{dUtc(b.ts)}</td><td>{b.kind}</td><td className="amb">{b.strategy_id}</td><td>{sym(b.instrument)} {b.tf}</td><td className="dim">{dUtc(b.from_ts)} → {dUtc(b.to_ts)}</td><td className="dim">{b.config_hash}</td></tr>)}</tbody>
        </table>
      </Card>
    </div>
  );
}

// Older saved runs predate the entry-style field; they were all market entries.
const styleNote = (c: any) => !c ? 'market entries (run predates entry styles)' : c.orderStyle === 'limit'
  ? `limit entries · maker ${pct(c.makerFee, 2, false)} / taker ${pct(c.takerFee, 2, false)}` : `market entries · taker ${pct(c.takerFee, 2, false)}`;

function BacktestView({ r }: { r: any }) {
  const series = useMemo(() => r?.equity ? [{ name: 'equity', type: 'area' as const, data: r.equity.map((x: any) => ({ t: x.t, v: x.e })) }] : [], [r]);
  if (!r?.metrics) return <div className="empty">No metrics.</div>;
  const m = r.metrics;
  return (
    <div className="col" style={{ height: '100%' }}>
      <div className="row wrap" style={{ alignItems: 'stretch' }}>
        {[['Net', pct(m.netReturn)], ['Buy & hold', pct(r.baseline?.buyHold)], ['Trades', m.trades], ['Win', pct(m.winRate, 0, false)], ['PF', num(m.profitFactor, 2)], ['Expectancy', usd(m.expectancy)], ['Max DD', pct(m.maxDrawdown, 2, false)], ['Sharpe', num(m.sharpe, 2)], ['Fees', usd(m.fees)], ['Exposure', pct(m.exposure, 0, false)], ...(r.config?.orderStyle === 'limit' ? [['Fill rate', `${pct(m.fillRate, 0, false)} (${m.missedEntries} missed)`]] : [])].map(([k, v]) => <div key={k as string} className="stat"><span className="k">{k}</span><span className="v" style={{ fontSize: 13 }}>{v as any}</span></div>)}
      </div>
      <div className="grow" style={{ minHeight: 140 }}>{series.length > 0 && <MiniChart series={series} />}</div>
      <div className="note">{r.bars} bars · {dUtc(r.from)} → {dUtc(r.to)} · {styleNote(r.config)}. Sharpe annualized from daily equity (365d); short samples make it unreliable.</div>
    </div>
  );
}

function WalkForward({ r }: { r: any }) {
  return (
    <div>
      <div className="row wrap" style={{ alignItems: 'stretch' }}>
        <div className="stat"><span className="k">OOS trades</span><span className="v">{r.oos.trades}</span></div>
        <div className="stat"><span className="k">OOS win</span><span className="v">{pct(r.oos.winRate, 0, false)}</span></div>
        <div className="stat"><span className="k">OOS PF</span><span className="v">{num(r.oos.profitFactor, 2)}</span></div>
        <div className="stat"><span className="k">OOS expectancy</span><span className={`v ${cls(r.oos.expectancy)}`}>{usd(r.oos.expectancy)}</span></div>
        <div className="stat"><span className="k">Bootstrap P5/P50/P95</span><span className="v" style={{ fontSize: 12 }}>{r.oos.bootstrap ? `${pct(r.oos.bootstrap.p05)} / ${pct(r.oos.bootstrap.p50)} / ${pct(r.oos.bootstrap.p95)}` : 'n<5'}</span></div>
        {r.config?.orderStyle === 'limit' && <div className="stat"><span className="k">OOS fill rate</span><span className="v">{pct(r.oos.fillRate, 0, false)} <span className="dim" style={{ fontSize: 10 }}>({r.oos.missedEntries} missed)</span></span></div>}
        <div className="stat"><span className="k">Param sets tried</span><span className="v">{r.combosTried}</span></div>
      </div>
      <table className="t" style={{ marginTop: 8 }}>
        <thead><tr><th>Fold</th><th>Train to</th><th>Test</th><th>Chosen params</th><th className="r">IS exp.</th><th className="r">IS trades</th><th className="r">OOS exp.</th><th className="r">OOS trades</th><th className="r">OOS net</th><th className="r">B&amp;H</th></tr></thead>
        <tbody>{r.folds.map((f: any) => <tr key={f.fold}><td>{f.fold}</td><td>{dUtc(f.trainTo)}</td><td>{dUtc(f.testFrom)} → {dUtc(f.testTo)}</td><td className="dim ell" style={{ maxWidth: 220 }} title={JSON.stringify(f.params)}>{JSON.stringify(f.params)}</td><td className={`r ${cls(f.inSample.expectancy)}`}>{usd(f.inSample.expectancy)}</td><td className="r">{f.inSample.trades}</td><td className={`r ${cls(f.outOfSample.expectancy)}`}>{usd(f.outOfSample.expectancy)}</td><td className="r">{f.outOfSample.trades}</td><td className={`r ${cls(f.outOfSample.netReturn)}`}>{pct(f.outOfSample.netReturn)}</td><td className={`r ${cls(f.oosBuyHold)}`}>{pct(f.oosBuyHold)}</td></tr>)}</tbody>
      </table>
      <div className="note">{styleNote(r.config)}. {r.note} When in-sample is strong but out-of-sample is weak, the parameters are likely overfit.</div>
    </div>
  );
}
