// TRADES (Bot Trades Visual): pick a coin and see exactly where the bot bought and sold on the chart, with the
// result of each round trip, the open position's levels, and Mini Claude narrating the bot's real activity.
import { useMemo, useState } from 'react';
import { usePoll, useStore, select } from '../lib/store';
import { pct, usd, px, cls, heat, dUtc, tUtc, sym, ok } from '../lib/fmt';
import { TradeChart, type TradeMark } from '../components/TradeChart';
import { TraderDesk } from '../components/TraderDesk';

const TFS = ['5m', '15m', '1h'];

export function TradesPage() {
  const tick = useStore((s) => s.ordersTick);
  const tickers = useStore((s) => s.tickers);
  const globalSel = useStore((s) => s.selected);
  const { data: d } = usePoll<any>('/bot/summary', 10_000, [tick]);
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
      .map((t: any) => ({ id: t.id, opened: t.opened, closed: t.closed, entry: t.entry, exit: t.exit, ret: t.ret, qty: t.qty }));
    const open = (d?.open ?? []).filter((p: any) => p.instrument === id)
      .map((p: any) => ({ id: p.id, opened: p.opened_at, entry: p.entry_price, open: true, stop: p.stop, target: p.take_profit, qty: p.qty, ret: p.uret }));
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
          <div className="sp"><span className="dim2 ell">pick a coin the bot traded · ▲ buy ▼ sell · dashed line = the round trip, green won, red lost</span></div>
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
            {!traded.length && <span className="dim2">The bot hasn't traded yet.</span>}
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
      </div>

      <div className="tvis-side">
        <div className="panel" style={{ flex: 'none' }}>
          <div className="ph"><span className="ttl nowrap">Mini Claude</span><div className="sp">{d && <span className={cls(d.ret)} style={{ fontWeight: 800 }}>account {pct(d.ret)}</span>}</div></div>
          <TraderDesk spark={spark} summary={d} />
        </div>
        <div className="panel" style={{ flex: 1, minHeight: 0 }}>
          <div className="ph"><span className="ttl">{sym(id).replace('-USD', '')} trades · click to zoom</span></div>
          <div className="pb">
            {rows.map((t: any) => {
              const r = t.isOpen ? t.uret : t.ret;
              return (
                <div key={t.id} className={`tvis-trade ${focus === t.id ? 'on' : ''}`} onClick={() => setFocus(t.id)}>
                  <div className="tvis-trade-top">
                    <span className="b buy">BUY</span><b style={{ color: '#fff' }}>{px(t.isOpen ? t.entry_price : t.entry)}</b>
                    <span className="dim2">→</span>
                    {t.isOpen ? <span className="tvis-live">HOLDING</span> : <><span className="b sell">SELL</span><b style={{ color: '#fff' }}>{px(t.exit)}</b></>}
                    <span className="hc" style={{ marginLeft: 'auto', ...heat(r, 0.01) }}>{ok(r) ? pct(r) : '—'}</span>
                  </div>
                  <div className="dim2" style={{ fontSize: 10.5, marginTop: 2 }}>
                    {dUtc(t.isOpen ? t.opened_at : t.opened).slice(5)}{t.isOpen ? ' · open now' : ` → ${tUtc(t.closed, false)} · ${String(t.reason).replace(/_/g, ' ')}`} · <span className={cls(t.isOpen ? t.upnl : t.pnl)}>{usd(t.isOpen ? t.upnl : t.pnl)}</span> · {String(t.strategy).split('@')[0].replace(/_/g, ' ')}
                  </div>
                </div>
              );
            })}
            {!rows.length && <div className="empty">No bot trades on {sym(id)} yet. The chart still shows live candles.</div>}
          </div>
        </div>
      </div>
    </div>
  );
}
