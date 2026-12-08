// Alpaca paper mirror: connection status, the paper account, and AXON's simulator vs Alpaca's paper fills for the
// same decisions. Reads /api/broker/alpaca only; API keys never reach the browser.
import { usePoll } from '../lib/store';
import { px, usd, bps, tUtc, qty, cls } from '../lib/fmt';
import { Card, Badge } from './Layout';

const STATE_BADGE: Record<string, string> = { ready: 'ok', connecting: 'connecting', error: 'error', refused: 'fail', no_keys: 'blocked', off: 'disabled' };

export function AlpacaPanel() {
  const d = usePoll<any>('/broker/alpaca', 5000).data;
  const st = d?.state ?? 'connecting';
  const rows: any[] = d?.comparison ?? [];
  return (
    <Card title="Alpaca paper mirror" right={<span className="row" style={{ gap: 6 }}><span className="dim2">same decisions, second fill engine</span><Badge s={STATE_BADGE[st] ?? 'pending'}>{st === 'no_keys' ? 'no keys' : st}</Badge></span>}
      bodyStyle={{ padding: 0, maxHeight: 260, overflow: 'auto' }}>
      {(st === 'no_keys' || st === 'off') && (
        <div className="note" style={{ padding: 8 }}>
          {d?.reason}. To connect: create <b>paper</b> API keys in the Alpaca dashboard (Paper Trading → API Keys), copy <code>.env.example</code> to <code>.env</code>, paste them there, and restart AXON.
          AXON only ever connects to <code>{d?.endpoint ?? 'paper-api.alpaca.markets'}</code> and refuses non-paper accounts.
        </div>
      )}
      {(st === 'error' || st === 'refused') && <div className="dn" style={{ padding: 8 }}>{d?.reason}</div>}
      {d?.account && (
        <div className="dim2" style={{ padding: '4px 8px', borderBottom: '1px solid var(--line)' }}>
          Account <span className="amb">{d.account.number}</span> · equity {usd(d.account.equity)} · cash {usd(d.account.cash)} · buying power {usd(d.account.buyingPower)} · crypto {d.account.cryptoStatus ?? '—'} · as of {tUtc(d.account.asOf)}
          {d.lastError && <span className="dn" title={d.lastError.msg}> · last error {tUtc(d.lastError.ts)}: {d.lastError.msg.slice(0, 90)}</span>}
        </div>
      )}
      {d?.account && (
        <table className="t">
          <thead><tr><th>Time</th><th>Coin</th><th>AXON entry</th><th>Alpaca entry</th><th className="r">Δ entry</th><th>AXON exit</th><th>Alpaca exit</th><th className="r">AXON gross</th><th className="r">Alpaca gross</th></tr></thead>
          <tbody>
            {rows.length === 0 && <tr><td colSpan={9} className="dim2">No AXON entries since the mirror connected. Each paper entry AXON places is copied here.</td></tr>}
            {rows.map((r) => (
              <tr key={r.cycleId}>
                <td>{tUtc(r.ts)}</td>
                <td className="amb">{r.symbol}</td>
                <td>{r.sim.entryStatus ?? '—'} {r.sim.entryPrice ? `${qty(r.sim.entryQty)} @ ${px(r.sim.entryPrice)}` : r.sim.limitPrice ? <span className="dim">LMT {px(r.sim.limitPrice)}</span> : ''}</td>
                <td title={r.alpaca.skipReason ?? undefined}>
                  <span className={r.alpaca.status === 'skipped' ? 'dim' : ''}>{r.alpaca.status}</span>{' '}
                  {r.alpaca.entryPrice ? `${qty(r.alpaca.entryQty)} @ ${px(r.alpaca.entryPrice)}` : r.alpaca.limitPrice ? <span className="dim">LMT {px(r.alpaca.limitPrice)}</span> : ''}
                  {r.alpaca.skipReason && <div className="dim" style={{ whiteSpace: 'normal', fontSize: 10 }}>{r.alpaca.skipReason}</div>}
                </td>
                <td className="r">{bps(r.entryDiffBps)}</td>
                <td>{r.sim.exitPrice ? `${r.sim.exitReason} @ ${px(r.sim.exitPrice)}` : r.sim.open ? <span className="dim">open</span> : '—'}</td>
                <td>{r.alpaca.exitPrice ? `${qty(r.alpaca.exitQty)} @ ${px(r.alpaca.exitPrice)}` : '—'}</td>
                <td className={`r ${cls(r.sim.grossPnl)}`}>{usd(r.sim.grossPnl)}</td>
                <td className={`r ${cls(r.alpaca.grossPnl)}`}>{usd(r.alpaca.grossPnl)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {d?.account && <div className="note" style={{ padding: '4px 8px' }}>Gross P&amp;L is price-only, before fees, for both. Alpaca's paper fills are also simulated (by Alpaca), so this compares two paper fill models, not real executions. The mirror only touches coins it opened.</div>}
    </Card>
  );
}
