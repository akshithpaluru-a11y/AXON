// Bottom execution panel: paper positions, orders, fills, risk decisions and live agent activity.
import { useState } from 'react';
import { usePoll, useStore, useDemo, select } from '../lib/store';
import { post } from '../lib/api';
import { px, qty, usd, pct, cls, tUtc, sym, bps, stopNow } from '../lib/fmt';
import { Badge, OrderBadge, OrderType } from './Layout';

const TABS = ['POSITIONS', 'ORDERS', 'FILLS', 'RISK GATE', 'AGENT LOG'] as const;

export function ExecPanel() {
  const [tab, setTab] = useState<(typeof TABS)[number]>('POSITIONS');
  const tick = useStore((s) => s.ordersTick);
  const eq = useStore((s) => s.equity);
  const killed = useStore((s) => s.killed);
  return (
    <div className="panel" style={{ height: '100%' }}>
      <div className="ph">
        {TABS.map((t) => <span key={t} onClick={() => setTab(t)} style={{ cursor: 'pointer', color: tab === t ? 'var(--amber)' : undefined }}>{t}</span>)}
        <div className="sp">
          <span className="b paper">PAPER</span>
          <span>EQ <b>{usd(eq?.equity)}</b></span>
          <span>UPNL <b className={cls(eq?.unrealized)}>{usd(eq?.unrealized)}</b></span>
          <span>RPNL <b className={cls(eq?.realized)}>{usd(eq?.realized)}</b></span>
          <span>EXPO {usd(eq?.exposure)}</span>
          <button className={killed ? 'on' : 'danger'} onClick={() => void post('/risk/kill', { on: !killed })}>{killed ? 'RELEASE KILL' : 'KILL SWITCH'}</button>
          <button className="danger" onClick={() => { if (confirm('Flatten ALL paper positions at market?')) void post('/risk/flatten'); }}>FLATTEN</button>
        </div>
      </div>
      <div className="pb">
        {tab === 'POSITIONS' && <Positions tick={tick} />}
        {tab === 'ORDERS' && <Orders tick={tick} />}
        {tab === 'FILLS' && <Fills tick={tick} />}
        {tab === 'RISK GATE' && <RiskLog tick={tick} />}
        {tab === 'AGENT LOG' && <AgentLog />}
      </div>
    </div>
  );
}

function Positions({ tick }: { tick: number }) {
  const { data } = usePoll<any>('/paper/positions?limit=30', 3000, [tick]);
  const demo = useDemo();
  if (!data) return <div className="empty">loading…</div>;
  return (
    <table className="t">
      <thead><tr><th>Opened</th><th>Instrument</th><th>Strategy</th><th className="r">Qty</th><th className="r">Entry</th><th className="r">Mark</th><th className="r">Stop</th><th className="r">Target</th><th className="r">uPnL</th><th className="r">MFE/MAE</th><th>Time stop</th><th>Status</th><th /></tr></thead>
      <tbody>
        {data.open.length === 0 && <tr><td colSpan={13} className="dim2">{demo ? 'This demo places no trades.' : 'No open paper positions. Trades occur only when an approved strategy signal passes scoring and every risk check.'}</td></tr>}
        {data.open.map((p: any) => {
          const u = p.mark ? (p.mark - p.entry_price) * p.qty : null;
          return (
            <tr key={p.id}>
              <td>{tUtc(p.opened_at)}</td><td className="amb" style={{ cursor: 'pointer' }} onClick={() => select(p.instrument)}>{sym(p.instrument)}</td><td>{p.strategy}</td>
              <td className="r">{qty(p.qty)}</td><td className="r">{px(p.entry_price)}</td><td className="r">{px(p.mark)}</td><td className={`r ${p.meta?.lockStop != null ? 'up' : 'dn'}`} title={p.meta?.lockStop != null ? `raised to lock in profit; it started at ${px(p.stop)}` : undefined}>{px(stopNow(p))}</td><td className="r up">{px(p.take_profit)}</td>
              <td className={`r ${cls(u)}`}>{usd(u)}</td><td className="r">{pct(p.mfe)} / {pct(p.mae)}</td><td>{tUtc(p.time_stop_at)}</td><td><Badge s="live">open</Badge></td>
              <td><button onClick={() => void post(`/paper/close/${p.id}`)}>close</button></td>
            </tr>
          );
        })}
        {data.closed.slice(0, 20).map((p: any) => (
          <tr key={p.id} className="dim">
            <td>{tUtc(p.opened_at)}</td><td>{sym(p.instrument)}</td><td>{p.strategy}</td><td className="r">{qty(p.qty)}</td><td className="r">{px(p.entry_price)}</td><td className="r">{px(p.exit_price)}</td>
            <td className="r">{px(p.stop)}</td><td className="r">{px(p.take_profit)}</td><td className={`r ${cls(p.realized_pnl)}`}>{usd(p.realized_pnl)}</td><td className="r">{pct(p.mfe)} / {pct(p.mae)}</td><td>{tUtc(p.closed_at)}</td><td><Badge s="pending">{p.exit_reason}</Badge></td><td />
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Orders({ tick }: { tick: number }) {
  const { data } = usePoll<any>('/paper/orders?limit=100', 5000, [tick]);
  return (
    <table className="t">
      <thead><tr><th>Time</th><th>Instrument</th><th>Side</th><th>Intent</th><th>Type</th><th className="r">Qty</th><th className="r">Filled</th><th className="r">Avg</th><th className="r">Slip</th><th className="r">Lat</th><th>Status</th><th>Strategy / agent</th><th>Reason</th></tr></thead>
      <tbody>
        {data?.items.length === 0 && <tr><td colSpan={13} className="dim2">No paper orders yet.</td></tr>}
        {data?.items.map((o: any) => (
          <tr key={o.id}>
            <td>{tUtc(o.ts)}</td><td className="amb">{sym(o.instrument)}</td><td className={o.side === 'buy' ? 'up' : 'dn'}>{o.side.toUpperCase()}</td><td>{o.intent}</td><td><OrderType o={o} /></td>
            <td className="r">{qty(o.qty)}</td><td className="r">{qty(o.filled_qty)}</td><td className="r">{px(o.avg_price)}</td><td className="r">{bps(o.slippage_bps)}</td><td className="r">{o.latency_ms ? `${o.latency_ms}ms` : '—'}</td>
            <td><OrderBadge status={o.status} /></td>
            <td className="dim">{o.strategy} · {o.agent}</td><td className="dim ell" style={{ maxWidth: 380 }} title={o.reject_reason ?? o.rationale}>{o.reject_reason ?? o.rationale}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

function Fills({ tick }: { tick: number }) {
  const { data } = usePoll<any>('/paper/fills?limit=100', 5000, [tick]);
  return (
    <table className="t">
      <thead><tr><th>Time</th><th>Instrument</th><th>Side</th><th className="r">Price</th><th className="r">Qty</th><th className="r">Notional</th><th className="r">Fee</th><th>Liquidity</th><th>Book age at fill</th></tr></thead>
      <tbody>
        {data?.items.length === 0 && <tr><td colSpan={9} className="dim2">No fills yet.</td></tr>}
        {data?.items.map((f: any) => (
          <tr key={f.id}><td>{tUtc(f.ts)}</td><td className="amb">{sym(f.instrument)}</td><td className={f.side === 'buy' ? 'up' : 'dn'}>{f.side}</td><td className="r">{px(f.price)}</td><td className="r">{qty(f.qty)}</td><td className="r">{usd(f.price * f.qty)}</td><td className="r">{usd(f.fee)}</td><td>{f.liquidity} (simulated)</td><td>{f.ts - f.book_ts} ms</td></tr>
        ))}
      </tbody>
    </table>
  );
}

function RiskLog({ tick }: { tick: number }) {
  const { data } = usePoll<any>('/risk', 5000, [tick]);
  return (
    <table className="t">
      <thead><tr><th>Time</th><th>Client order id</th><th>Result</th><th>Policy</th><th>Failed checks</th></tr></thead>
      <tbody>
        {data?.decisions.length === 0 && <tr><td colSpan={5} className="dim2">No risk decisions yet. Every order intent is recorded here with each check result.</td></tr>}
        {data?.decisions.map((d: any) => (
          <tr key={d.id}><td>{tUtc(d.ts)}</td><td className="dim">{d.client_order_id}</td><td><Badge s={d.approved ? 'ok' : 'rejected'}>{d.approved ? 'approved' : 'rejected'}</Badge></td><td>v{d.policy_version}</td>
            <td className="ell" style={{ maxWidth: 700 }}>{d.checks.filter((c: any) => !c.pass).map((c: any) => `${c.name}: ${c.detail}`).join(' · ') || <span className="dim2">all {d.checks.length} passed</span>}</td></tr>
        ))}
      </tbody>
    </table>
  );
}

function AgentLog() {
  const jobs = useStore((s) => s.jobs);
  return (
    <table className="t">
      <thead><tr><th>Time</th><th>Agent</th><th>Task</th><th className="r">ms</th><th>Result</th></tr></thead>
      <tbody>{jobs.slice(0, 200).map((j, i) => <tr key={i}><td>{tUtc(j.ts)}</td><td className="amb">{j.agent}</td><td>{j.task}</td><td className="r">{j.ms?.toFixed(0)}</td><td className={j.ok ? '' : 'dn'}>{j.summary}</td></tr>)}</tbody>
    </table>
  );
}
