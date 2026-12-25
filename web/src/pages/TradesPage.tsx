// TRADES (Bot Trades Visual): pick a coin and see exactly where the bot bought and sold on the chart, with the
// result of each round trip, the open position's levels, and Mini Claude narrating the bot's real activity.
import { useMemo, useState } from 'react';
import { usePoll, useStore, useDemo, select } from '../lib/store';
import { pct, usd, px, cls, heat, dUtc, tUtc, sym, ok, legs, stopNow } from '../lib/fmt';
import { TradeChart, type TradeMark } from '../components/TradeChart';
import { TraderDesk } from '../components/TraderDesk';

const TFS = ['5m', '15m', '1h'];

export function TradesPage() {
  const tick = useStore((s) => s.ordersTick);
  const tickers = useStore((s) => s.tickers);
  const globalSel = useStore((s) => s.selected);
  const { data: d } = usePoll<any>('/bot/summary', 10_000, [tick]);
  const demo = useDemo();
  const [tf, setTf] = useState(() => localStorage.getItem('axon.tvis.tf') ?? '5m');
  const [pick, setPick] = useState<string | null>(() => localStorage.getItem('axon.tvis.id'));
  const [focus, setFocus] = useState<string | null>(null);

  // coins the bot has touched, most recent first
  const traded = useMemo(() => {
    const m = new Map<string, { id: string; asset: string; n: number; pnl: number; last: number; open: boolean }>();
    for (const p of d?.open ?? []) m.set(p.instrument, { id: p.instrument, asset: p.asset, n: 0, pnl: p.upnl ?? 0, last: p.opened_at, open: true });
    for (const t of d?.trades ?? []) {
      const e = m.get(t.instrument) ?? { id: t.instrument, asset: t.asset, n: 0, pnl: 0, last: 0, open: false };
      e.n++; e.pnl += t.pnl; e.last = Math.max(e.last, t.closed);
      m.set(t.instrument, e);
    }
    return [...m.values()].sort((a, b) => Number(b.open) - Number(a.open) || b.last - a.last);
  }, [d]);
  const id = pick ?? traded[0]?.id ?? globalSel ?? 'coinbase:BTC-USD';
  const choose = (x: string) => { setPick(x); setFocus(null); localStorage.setItem('axon.tvis.id', x); select(x); };

  const marks: TradeMark[] = useMemo(() => {
    const closed = (d?.trades ?? []).filter((t: any) => t.instrument === id)
      .map((t: any) => ({ id: t.id, side: t.side, opened: t.opened, closed: t.closed, entry: t.entry, exit: t.exit, ret: t.ret, qty: t.qty }));
    const open = (d?.open ?? []).filter((p: any) => p.instrument === id)
      .map((p: any) => ({ id: p.id, side: p.side, opened: p.opened_at, entry: p.entry_price, open: true, stop: stopNow(p), target: p.take_profit, qty: p.qty, ret: p.uret }));
    return [...open, ...closed];
  }, [d, id]);
  const rows = useMemo(() => [...(d?.open ?? []).filter((p: any) => p.instrument === id).map((p: any) => ({ ...p, isOpen: true })), ...(d?.trades ?? []).filter((t: any) => t.instrument === id)], [d, id]);
  const closedHere = (d?.trades ?? []).filter((t: any) => t.instrument === id);
  const wins = closedHere.filter((t: any) => t.pnl > 0).length;
  const pnlHere = closedHere.reduce((a: number, t: any) => a + t.pnl, 0);
  const { data: sparks } = usePoll<any>('/sparks?tf=5m&n=60', 60_000);
  const spark = (sparks?.series?.[sym(id).replace('-USD', '')] ?? []).map((b: any) => b.c);
  const allIds = Object.keys(tickers).filter((k) => k.startsWith('coinbase:')).sort();

  return (
    <div className="tvis">
      <div className="panel tvis-head">
        <div className="ph">
          <span className="ttl nowrap">Bot trades visual</span>
          <div className="sp"><span className="dim2 ell">{demo ? 'pick a coin to see its live chart' : 'pick a coin the bot traded · ▲ buy ▼ sell · dashed line = the round trip, green won, red lost'}</span></div>
        </div>
        <div className="tvis-bar">
          <div className="tvis-chips">
            {traded.map((t) => (
              <button key={t.id} className={`tvis-chip ${t.id === id ? 'on' : ''}`} onClick={() => choose(t.id)}>
                <b>{t.asset}</b>{t.open && <span className="tvis-live">OPEN</span>}
                <span className="dim2">{t.n} trade{t.n === 1 ? '' : 's'}</span>
                <span className={cls(t.pnl)}>{usd(t.pnl, 0)}</span>
              </button>
            ))}
            {!traded.length && <span className="dim2">{demo ? 'This demo places no trades. Setups the bot finds are on the BOT page.' : "The bot hasn't traded yet."}</span>}
          </div>
          <select value={id} onChange={(e) => choose(e.target.value)} title="any coin">
            {[...new Set([id, ...allIds])].map((x) => <option key={x} value={x}>{sym(x)}</option>)}
          </select>
          <div className="seg">{TFS.map((x) => <button key={x} className={x === tf ? 'on' : ''} onClick={() => { setTf(x); localStorage.setItem('axon.tvis.tf', x); }}>{x}</button>)}</div>
        </div>
      </div>

      <div className="panel tvis-chart">
        <div className="tvis-overlay">
          <div className="tvis-big">{sym(id)}</div>
          <div className="dim">{closedHere.length} closed trade{closedHere.length === 1 ? '' : 's'} · {wins} won · <span className={cls(pnlHere)} style={{ fontWeight: 700 }}>{usd(pnlHere)}</span>{focus && <> · <a onClick={() => setFocus(null)} style={{ cursor: 'pointer' }} className="amb">show all</a></>}</div>
        </div>
        <TradeChart id={id} tf={tf} trades={marks} focus={focus} />
        {focus && <TradeExplain id={focus} onClose={() => setFocus(null)} />}
      </div>

      <div className="tvis-side">
        <div className="panel" style={{ flex: 'none' }}>
          <div className="ph"><span className="ttl nowrap">Mini Claude</span><div className="sp">{d && <span className={cls(d.ret)} style={{ fontWeight: 800 }}>account {pct(d.ret)}</span>}</div></div>
          <TraderDesk spark={spark} summary={d} coin={sym(id).replace('-USD', '')} />
        </div>
        <div className="panel" style={{ flex: 1, minHeight: 0 }}>
          <div className="ph"><span className="ttl">{sym(id).replace('-USD', '')} trades · click to zoom</span></div>
          <div className="pb">
            {rows.map((t: any) => {
              const r = t.isOpen ? t.uret : t.ret;
              const L = legs(t.side);
              return (
                <div key={t.id} className={`tvis-trade ${focus === t.id ? 'on' : ''}`} onClick={() => setFocus(t.id)}>
                  <div className="tvis-trade-top">
                    <span className={`b ${L.inCls}`}>{L.in}</span><b style={{ color: '#fff' }}>{px(t.isOpen ? t.entry_price : t.entry)}</b>
                    <span className="dim2">→</span>
                    {t.isOpen ? <span className="tvis-live">{t.side === 'short' ? 'SHORT OPEN' : 'HOLDING'}</span> : <><span className={`b ${L.outCls}`}>{L.out}</span><b style={{ color: '#fff' }}>{px(t.exit)}</b></>}
                    <span className="hc" style={{ marginLeft: 'auto', ...heat(r, 0.01) }}>{ok(r) ? pct(r) : '—'}</span>
                  </div>
                  <div className="dim2" style={{ fontSize: 10.5, marginTop: 2 }}>
                    {dUtc(t.isOpen ? t.opened_at : t.opened).slice(5)}{t.isOpen ? ' · open now' : ` → ${tUtc(t.closed, false)} · ${String(t.reason).replace(/_/g, ' ')}`} · <span className={cls(t.isOpen ? t.upnl : t.pnl)}>{usd(t.isOpen ? t.upnl : t.pnl)}</span> · {String(t.strategy).split('@')[0].replace(/_/g, ' ')}
                  </div>
                </div>
              );
            })}
            {!rows.length && <div className="empty">{demo ? 'This demo places no trades.' : `No bot trades on ${sym(id)} yet.`} The chart still shows live candles.</div>}
          </div>
        </div>
      </div>
    </div>
  );
}


const VERDICT_CLS: Record<string, string> = { keep: 'idle', improve: 'running', retire: 'rejected' };
const dur = (ms: number) => { const m = ms / 60_000; return m < 60 ? `${m.toFixed(0)}m` : `${(m / 60).toFixed(1)}h`; };
const fnum = (v: number) => (Math.abs(v) >= 100 ? v.toFixed(2) : Math.abs(v) >= 1 ? v.toFixed(3) : v.toPrecision(4));

/** Everything recorded about one trade: why it bought, the plan, how it went, why it sold, what the review did. */
function TradeExplain({ id, onClose }: { id: string; onClose: () => void }) {
  const { data: t, err: error } = usePoll<any>(`/bot/trade/${encodeURIComponent(id)}`, 15_000, [id]);
  if (error) return <div className="explain"><div className="dim2">could not load trade: {String(error)}</div></div>;
  if (!t) return <div className="explain"><div className="dim2">loading…</div></div>;
  const w = t.why ?? {};
  const open = t.status !== 'closed';
  const L = legs(t.side);
  return (
    <div className="explain" onClick={(e) => e.stopPropagation()}>
      <div className="explain-h">
        <span className="amb" style={{ fontWeight: 900, letterSpacing: '.06em' }}>{L.why} {t.asset}</span>
        <span className="dim2">{t.strategyName} · {dUtc(t.opened)}Z</span>
        <span className="explain-x" onClick={onClose} title="close">✕</span>
      </div>
      {w.rationale && <div className="explain-why">“{w.rationale}”</div>}
      <div className="explain-grid">
        <div>
          <div className="k-lbl">Score</div>
          <div><span className="big-num" style={{ fontSize: 22 }}>{w.score ?? '—'}</span> <span className="dim2">/ {w.threshold} needed</span></div>
          <div className="explain-chips">{(w.parts ?? []).map((p: any, i: number) => <span key={i} className={p.delta >= 0 ? 'up' : 'dn'}>{p.delta >= 0 ? '+' : ''}{p.delta} {String(p.rule).replace(/_/g, ' ')}</span>)}</div>
        </div>
        <div>
          <div className="k-lbl">Signal facts</div>
          <div className="explain-facts">{(w.facts ?? []).map((f: any, i: number) => <span key={i}><span className="dim2">{f.fact}</span> <b>{typeof f.value === 'number' ? fnum(f.value) : String(f.value)}</b></span>)}{!(w.facts ?? []).length && <span className="dim2">none recorded</span>}</div>
        </div>
        <div>
          <div className="k-lbl">Risk gate</div>
          {w.risk ? <div><b className={w.risk.approved ? 'up' : 'dn'}>{w.risk.passed}/{w.risk.total} checks passed</b> <span className="dim2">policy v{w.risk.policyVersion}</span>
            {(w.risk.notable ?? []).map((c: any) => <div key={c.name} className="dim ell" style={{ fontSize: 10.5 }} title={c.detail}>{c.name.replace(/_/g, ' ')}: {c.detail}</div>)}</div> : <span className="dim2">not recorded</span>}
        </div>
        <div>
          <div className="k-lbl">The plan</div>
          <div style={{ fontSize: 11 }}>{w.orderType === 'limit' ? 'limit' : 'market'} {t.side === 'short' ? 'sell (short: sold first, buys back later)' : 'buy'} @ <b style={{ color: '#fff' }}>{px(t.entry)}</b></div>
          <div style={{ fontSize: 11 }}><span className="dn">stop {px(t.stop)}</span> · <span className="up">target {px(t.target)}</span></div>
          {t.timeStopAt && <div className="dim" style={{ fontSize: 10.5 }}>{t.side === 'short' ? 'buy back' : 'sell'} anyway after {dur(t.timeStopAt - t.opened)}</div>}
        </div>
      </div>
      <div className="explain-out">
        {open ? <span><span className="tvis-live">{t.side === 'short' ? 'SHORT OPEN' : 'HOLDING'}</span> <span className="dim">best so far {pct(t.mfe)} · worst {pct(-Math.abs(t.mae ?? 0))}</span></span> : <>
          <span className={`b ${L.outCls}`}>{L.out}</span> @ <b style={{ color: '#fff' }}>{px(t.exit)}</b> <span className="dim">{String(t.exitReason).replace(/_/g, ' ')} after {dur(t.closed - t.opened)}</span>
          <span className="hc" style={heat(t.ret, 0.01)}>{pct(t.ret)}</span> <b className={cls(t.pnl)}>{usd(t.pnl)}</b>
          <span className="dim2">best during trade {pct(t.mfe)} · worst {pct(-Math.abs(t.mae ?? 0))} · fees {usd(t.fees)}{t.borrowFee ? ` (incl. modelled borrow ${usd(t.borrowFee)})` : ''}{t.funding ? ` (incl. funding ${usd(t.funding)}${t.funding < 0 ? ' received' : ''})` : ''}</span></>}
      </div>
      {t.review && <div className="explain-rev"><span className={`b ${VERDICT_CLS[t.review.verdict]}`}>{t.review.verdict.toUpperCase()}</span> <span className="dim">{t.review.reasons.filter((x: string) => !x.startsWith('reviewed after the fact')).join('; ')}</span></div>}
    </div>
  );
}
