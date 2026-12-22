import { useState } from 'react';
import { usePoll, useStore, select } from '../lib/store';
import { post } from '../lib/api';
import { tUtc, ago, num, sym, px } from '../lib/fmt';
import { Card, Badge } from '../components/Layout';

export function AgentPage() {
  const { data, reload } = usePoll<any>('/agents', 3000);
  const [open, setOpen] = useState<string | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const act = async (path: string, body?: unknown) => { try { await post(path, body); setMsg(null); reload(); } catch (e) { setMsg((e as Error).message); } };
  const agents = data?.agents ?? [];
  const sel = agents.find((a: any) => a.id === open);
  return (
    <div className="grid" style={{ gridTemplateColumns: '1fr 360px', height: '100%', padding: 6 }}>
      <Card title="Agent network" right={<span className="dim2">status is read from the live runtime; nothing is simulated</span>} bodyStyle={{ padding: 0 }}>
        <table className="t">
          <thead><tr><th>Agent</th><th>Kind</th><th>Status</th><th>Can trade</th><th>Active / last task</th><th className="r">Runs</th><th className="r">Err</th><th className="r">Signals</th><th className="r">avg / p95 ms</th><th>Heartbeat</th><th>Cadence</th><th /></tr></thead>
          <tbody>
            {agents.map((a: any) => (
              <tr key={a.id} className={open === a.id ? 'sel' : ''} onClick={() => setOpen(a.id)} style={{ cursor: 'pointer' }}>
                <td><span className="amb">{a.id}</span><br /><span className="dim2">{a.name}</span></td>
                <td>{a.kind}</td>
                <td><Badge s={a.status}>{a.status}</Badge></td>
                <td>{a.canTrade ? <span className="warn">paper only</span> : <span className="dim2">no</span>}</td>
                <td style={{ minWidth: 260, maxWidth: 420, whiteSpace: 'normal' }} title={a.blockedReason ?? a.lastTask?.summary ?? ''}>{a.blockedReason ? <span className="dim2 clamp2">{a.blockedReason}</span> : a.activeTask ? <span className="blue">▶ {a.activeTask}</span> : a.lastTask ? <span className={`clamp2 ${a.lastTask.ok ? '' : 'dn'}`}>{a.lastTask.summary}</span> : <span className="dim2">no job yet</span>}</td>
                <td className="r">{a.runs}</td><td className={`r ${a.errors ? 'dn' : ''}`}>{a.errors}</td><td className="r">{a.signals}</td>
                <td className="r">{num(a.avgMs, 0)} / {num(a.p95Ms, 0)}</td><td>{ago(a.lastHeartbeat)} ago</td>
                <td>{a.cfg.intervalMs ? `${a.cfg.intervalMs / 1000}s` : 'event'}</td>
                <td onClick={(e) => e.stopPropagation()}>
                  {a.cfg.paused ? <button onClick={() => act(`/agents/${a.id}/resume`)}>resume</button> : <button onClick={() => act(`/agents/${a.id}/pause`)}>pause</button>}
                  {a.cfg.intervalMs && !a.blockedReason ? <button onClick={() => act(`/agents/${a.id}/run`)}>run</button> : null}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
        {msg && <div className="dn" style={{ padding: 6 }}>{msg}</div>}
        <div className="note" style={{ padding: 6 }}>Only A07-execution may reach the paper engine, and every order still passes the independent A06 risk gate. No agent holds exchange credentials; live trading does not exist in this build.</div>
      </Card>
      {sel ? <AgentDetail a={sel} act={act} /> : <Card title="Details"><div className="empty">Select an agent.</div></Card>}
    </div>
  );
}

function AgentDetail({ a, act }: { a: any; act: (p: string, b?: unknown) => void }) {
  const { data } = usePoll<any>(`/agents/jobs?agent=${a.id}&limit=60`, 4000, [a.id]);
  const [interval, setInterval_] = useState<string>(a.cfg.intervalMs ? String(a.cfg.intervalMs / 1000) : '');
  return (
    <Card title={`${a.id} · ${a.name}`} bodyStyle={{ padding: 6 }}>
      <div className="kv" style={{ marginBottom: 8 }}>
        <span>Role</span><span>{a.role}</span>
        <span>Tools</span><span>{a.tools.join(', ')}</span>
        <span>Data</span><span>{a.dataSources.join(', ')}</span>
        <span>Assets</span><span className="dim">{a.cfg.assets.join(' ')}</span>
        {a.cfg.permittedStrategies && <><span>Strategies</span><span>{a.cfg.permittedStrategies.join(', ')}</span></>}
      </div>
      {a.cfg.intervalMs !== null && !a.blockedReason && (
        <div className="row" style={{ marginBottom: 8 }}>
          <span className="dim">interval (s)</span><input style={{ width: 70 }} value={interval} onChange={(e) => setInterval_(e.target.value)} />
          <button onClick={() => act(`/agents/${a.id}/configure`, { intervalMs: Number(interval) * 1000 })}>apply</button>
        </div>
      )}
      {a.errorLog.length > 0 && <div style={{ marginBottom: 8 }}><div className="dim2">Recent errors</div>{a.errorLog.map((e: any, i: number) => <div key={i} className="dn" style={{ fontSize: 11 }}>{tUtc(e.ts)} {e.error}</div>)}</div>}
      <div className="dim2" style={{ marginBottom: 2 }}>Job history (persisted)</div>
      <table className="t" style={{ fontSize: 10.5 }}>
        <tbody>{data?.items.map((j: any) => <tr key={j.id}><td className="dim">{tUtc(j.started_at)}</td><td><Badge s={j.status === 'ok' ? 'ok' : j.status === 'running' ? 'running' : 'fail'}>{j.status}</Badge></td><td className="r">{num(j.duration_ms, 0)}ms</td><td style={{ whiteSpace: 'normal' }}>{j.task}: <span className="dim">{j.summary ?? j.error}</span></td></tr>)}</tbody>
      </table>
    </Card>
  );
}

/** On the public demo a setup that passes scoring is recorded as 'signals_only': nothing was wrong with it, the demo just doesn't trade. */
const signalOnly = (c: any) => String(c.reasons?.reject ?? '').startsWith('signals_only');
const statusOf = (c: any): string => (signalOnly(c) ? 'signal' : c.status);
const SIGNAL_WHY = 'passed scoring; this demo places no trades';

export function AlphaPage() {
  const tick = useStore((s) => s.ordersTick);
  const { data } = usePoll<any>('/candidates?limit=300', 5000, [tick]);
  const sig = usePoll<any>('/signals?limit=100', 10_000).data;
  const [open, setOpen] = useState<any>(null);
  const counts = (data?.items ?? []).reduce((m: Record<string, number>, c: any) => ((m[statusOf(c)] = (m[statusOf(c)] ?? 0) + 1), m), {});
  return (
    <div className="grid" style={{ gridTemplateColumns: '1fr 380px', height: '100%', padding: 6 }}>
      <Card title="Strategy candidates & orchestrator decisions" right={<span className="dim2">{Object.entries(counts).map(([k, v]) => `${k} ${v}`).join(' · ') || 'none yet'}</span>} bodyStyle={{ padding: 0 }}>
        <table className="t">
          <thead><tr><th>Time</th><th>Instrument</th><th>Strategy</th><th>Regime</th><th className="r">Score</th><th>Status</th><th>Why</th></tr></thead>
          <tbody>
            {data?.items.length === 0 && <tr><td colSpan={7} className="dim2">No candidates yet. Strategies evaluate every closed bar of their timeframe (5m, 15m or 1h); candidates appear only when a strategy's conditions are actually met.</td></tr>}
            {data?.items.map((c: any) => (
              <tr key={c.id} onClick={() => { setOpen(c); select(c.instrument); }} style={{ cursor: 'pointer' }} className={open?.id === c.id ? 'sel' : ''}>
                <td>{tUtc(c.ts)}</td><td className="amb">{sym(c.instrument)}</td><td>{c.strategy}</td><td className="dim">{c.regime ?? '—'}</td>
                <td className={`r ${c.score >= (data.scoring.threshold) ? 'up' : 'dim'}`}>{c.score}</td>
                <td><Badge s={c.status === 'ordered' || signalOnly(c) ? 'ok' : c.status === 'routed' ? 'running' : 'rejected'}>{statusOf(c)}</Badge></td>
                <td className="ell" style={{ maxWidth: 420 }}>{signalOnly(c) ? SIGNAL_WHY : c.reasons?.reject ?? c.reasons?.parts?.map((p: any) => `${p.rule} ${p.delta > 0 ? '+' : ''}${p.delta}`).join(', ')}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </Card>
      <div className="col gap" style={{ minHeight: 0 }}>
        <Card title={`Scoring ${data?.scoring.version ?? ''}`} style={{ flex: 'none' }}>
          <ol style={{ margin: 0, paddingLeft: 18, fontSize: 11 }}>{data?.scoring.rules.map((r: string) => <li key={r}>{r}</li>)}</ol>
        </Card>
        <Card title="Candidate detail" style={{ flex: 1 }}>
          {!open ? <div className="empty">Select a candidate.</div> : (
            <div style={{ fontSize: 11.5 }}>
              <div className="kv">
                <span>Signal</span><span>{open.evidence?.signal?.rationale}</span>
                <span>Ref / stop / target</span><span>{px(open.evidence?.signal?.ref)} / <span className="dn">{px(open.evidence?.signal?.stop)}</span> / <span className="up">{px(open.evidence?.signal?.target)}</span></span>
                <span>Time stop</span><span>{open.evidence?.signal?.maxBars} bars</span>
                <span>Expires</span><span>{tUtc(open.expires_at)}</span>
                <span>Order</span><span>{open.order_id ?? '—'}</span>
              </div>
              <div className="dim2" style={{ marginTop: 6 }}>Score breakdown</div>
              {open.reasons?.parts?.map((p: any) => <div key={p.rule} className="row"><span className={p.delta >= 0 ? 'up' : 'dn'} style={{ width: 40, textAlign: 'right' }}>{p.delta > 0 ? '+' : ''}{p.delta}</span><span>{p.rule}</span></div>)}
              {signalOnly(open) ? <div className="up" style={{ marginTop: 6 }}>{SIGNAL_WHY}</div> : open.reasons?.reject && <div className="dn" style={{ marginTop: 6 }}>Rejected: {open.reasons.reject}</div>}
              <div className="dim2" style={{ marginTop: 6 }}>Evidence</div>
              {open.evidence?.signal?.evidence?.map((e: any) => <div key={e.fact}>{e.fact}: {num(e.value, 4)}</div>)}
            </div>
          )}
        </Card>
        <Card title="Raw strategy signals (A03)" style={{ flex: 1 }} bodyStyle={{ padding: 0 }}>
          <table className="t" style={{ fontSize: 10.5 }}><tbody>{sig?.items.map((s: any) => <tr key={s.id}><td>{tUtc(s.ts)}</td><td className="amb">{sym(s.instrument)}</td><td>{s.strategy}</td><td className="dim ell" style={{ maxWidth: 200 }} title={s.detail}>{s.detail}</td></tr>)}</tbody></table>
        </Card>
      </div>
    </div>
  );
}
