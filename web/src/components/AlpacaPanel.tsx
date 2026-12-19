// Alpaca paper mirror: connection status, the paper account, and AXON's simulator vs Alpaca's paper fills for the
// same decisions; below it, the 200-day trend rule on SPY, QQQ and the biggest US stocks (broker/equity-trend.ts). Reads /api/broker/alpaca
// only; API keys never reach the browser.
import { usePoll } from '../lib/store';
import { px, usd, bps, tUtc, qty, cls, pct } from '../lib/fmt';
import { Card, Badge } from './Layout';

const STATE_BADGE: Record<string, string> = { ready: 'ok', connecting: 'connecting', error: 'error', refused: 'fail', no_keys: 'blocked', off: 'disabled' };

export function AlpacaPanel() {
  const d = usePoll<any>('/broker/alpaca', 5000).data;
  const st = d?.state ?? 'connecting';
  const rows: any[] = d?.comparison ?? [];
  return (
    <Card title="Alpaca paper mirror" right={<span className="row" style={{ gap: 6 }}><span className="dim2">same decisions, second fill engine</span><Badge s={STATE_BADGE[st] ?? 'pending'}>{st === 'no_keys' ? 'no keys' : st}</Badge></span>}
      bodyStyle={{ padding: 0, maxHeight: 380, overflow: 'auto' }}>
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
      <TrendTable t={d?.trend} />
    </Card>
  );
}

/** The 200-day trend rule on SPY, QQQ and big stocks: what the last close says, what is held, and how it compares with just holding. */
function TrendTable({ t }: { t: any }) {
  if (!t || t.state === 'off' || t.state === 'no_keys') return null;
  const ret = (r: any) => (r.realized + (r.unrealized ?? 0)) / r.usd;
  const rank = (r: any) => (r.held || r.pending ? 0 : r.want === 'hold' ? 1 : 2);
  const rows: any[] = [...(t.symbols ?? [])].sort((a, b) => rank(a) - rank(b) || (b.signal?.gap ?? -9) - (a.signal?.gap ?? -9));
  const T = t.totals;
  return (
    <>
      <div className="dim2" style={{ padding: '6px 8px 4px', borderTop: '1px solid var(--line)' }}>
        <span className="amb">Stocks · 200-day trend</span> · {t.rule} · about $10k for SPY and QQQ, $2k per stock · decided on the daily close, filled at the next open
        {t.lastCheck && <> · checked {tUtc(t.lastCheck)}</>}
        {t.state !== 'ready' && <span className="dn"> · {t.state}: {t.reason}</span>}
        {t.lastError && <span className="dn" title={t.lastError.msg}> · last error {tUtc(t.lastError.ts)}: {t.lastError.msg.slice(0, 90)}</span>}
      </div>
      {T && (
        <div className="dim2" style={{ padding: '0 8px 4px' }}>
          Rule says hold <span className="amb">{T.ruleSaysHold}</span> of {T.slots} · holding {T.holding} worth {usd(T.invested, 0)} ·
          P&amp;L <span className={cls(T.realized + T.unrealized)}>{usd(T.realized + T.unrealized)}</span> ({pct(T.ruleReturn, 2)} of {usd(T.slotUsd, 0)} in slots) ·
          just holding every slot since the start <span className={cls(T.holdOnly)}>{pct(T.holdOnly, 2)}</span>
        </div>
      )}
      <table className="t">
        <thead><tr><th>Symbol</th><th>Close of</th><th className="r">Close</th><th className="r">200-day avg</th><th className="r">Gap</th><th>Rule says</th><th>Holding</th><th className="r">Open P&amp;L</th><th className="r">Closed P&amp;L</th><th className="r">Rule return</th><th className="r">Just holding</th></tr></thead>
        <tbody>
          {rows.map((r: any) => {
            const g = r.signal;
            return (
              <tr key={r.symbol}>
                <td className="amb">{r.symbol}</td>
                <td>{g?.date ?? '—'}</td>
                <td className="r">{g ? px(g.raw) : '—'}</td>
                <td className="r">{g ? px((g.sma * g.raw) / g.close) : '—'}</td>
                <td className={`r ${cls(g?.gap)}`}>{pct(g?.gap, 1)}</td>
                <td>{r.want ?? '—'}{r.pending && <span className="dim"> · {r.pending.side} {r.pending.qty} at the next open</span>}{r.want === 'hold' && r.tooPricey && !r.held && <span className="dim"> · one share is over its {usd(r.usd, 0)} slot</span>}</td>
                <td>{r.held ? `${r.held.qty} @ ${px(r.held.avg)}` : <span className="dim">none</span>}</td>
                <td className={`r ${cls(r.unrealized)}`}>{usd(r.unrealized)}</td>
                <td className={`r ${cls(r.realized)}`}>{usd(r.realized)}</td>
                <td className={`r ${cls(ret(r))}`}>{pct(ret(r), 1)}</td>
                <td className={`r ${cls(r.holdOnly?.ret)}`} title={r.holdOnly ? `since the close of ${r.holdOnly.since}` : undefined}>{pct(r.holdOnly?.ret, 1)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="note" style={{ padding: '4px 8px' }}>Paper only. In the replay (scripts/stock-test.ts) this rule never beat just holding: on SPY since 2000 it made 6.2%/yr against 8.0% (worst drop −24% against −55%), and on the 30 biggest stocks of 2009 it made 11.6%/yr from 2010 against 13.0% for holding them all (−23% against −31%). Returns here are price-only, before dividends.</div>
    </>
  );
}
