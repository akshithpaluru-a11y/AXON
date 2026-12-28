// BOT: how the trading bot is doing. Account return, every buy and sell, % per trade, the per-trade strategy review
// (keep / improve / retire) and controls. All numbers come from the paper ledger; nothing here is estimated.
import { useEffect, useMemo, useState } from 'react';
import { usePoll, useStore, useDemo, select, goto } from '../lib/store';
import { post } from '../lib/api';
import { px, pct, usd, cls, qty, dUtc, tUtc, heat, ok, sym, num, legs, fillLeg } from '../lib/fmt';
import { MiniChart } from '../components/MiniChart';
import { Badge } from '../components/Layout';

const STAGE_ORDER = (stage: string) => (stage === 'paper' ? 0 : stage === 'research' ? 1 : 2);

const dur = (ms: number | null | undefined) => {
  if (!ok(ms)) return '—';
  const m = ms / 60_000;
  return m < 60 ? `${m.toFixed(0)}m` : m < 1440 ? `${(m / 60).toFixed(1)}h` : `${(m / 1440).toFixed(1)}d`;
};
const REASON: Record<string, string> = { target: 'take-profit hit', stop: 'stop-loss hit', profit_lock: 'locked profit (stop raised)', time_stop: 'time limit (flat or losing)', operator_close: 'closed by you', flatten: 'flatten-all', kill: 'kill switch' };
/** Time-limit cell: the countdown, or once it ran out with the position winning, that the stop now locks in profit. */
const timeCell = (p: any) => {
  if (!p.time_stop_at) return '—';
  if (p.meta?.lockStop != null) return <span className="up" title="It was in profit when its time ran out, so it stays open with the stop raised to lock in half the gain. It closes at that stop, the take-profit, or 3x its hold time.">past limit · profit locked</span>;
  return <span title="When this runs out: a flat or losing trade closes; a winning one stays open with its stop raised to lock in half the gain.">{dur(Math.max(0, p.time_stop_at - Date.now()))} left</span>;
};
const VERDICT: Record<string, { s: string; label: string }> = { keep: { s: 'idle', label: 'KEEP' }, improve: { s: 'running', label: 'IMPROVE' }, retire: { s: 'rejected', label: 'RETIRED' } };

/** Faint area sparkline drawn behind a KPI (real series only). */
function KpiSpark({ pts, up }: { pts: number[]; up: boolean }) {
  if (pts.length < 2) return null;
  const lo = Math.min(...pts), hi = Math.max(...pts), r = hi - lo || 1;
  const line = pts.map((v, i) => `${i ? 'L' : 'M'}${((i / (pts.length - 1)) * 100).toFixed(2)},${(38 - ((v - lo) / r) * 34).toFixed(2)}`).join(' ');
  const c = up ? '#19d68e' : '#3a8dff'; // a losing curve is drawn in neutral blue so it doesn't fight the red number
  return (
    <svg className="kpi-spark" viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden>
      <defs><linearGradient id="kpisg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor={c} stopOpacity=".22" /><stop offset="1" stopColor={c} stopOpacity="0" /></linearGradient></defs>
      <path d={`${line} L100,40 L0,40 Z`} fill="url(#kpisg)" />
      <path d={line} fill="none" stroke={c} strokeOpacity=".7" strokeWidth="1" vectorEffect="non-scaling-stroke" />
    </svg>
  );
}

function Kpi({ k, v, c, sub, big, bg }: { k: string; v: React.ReactNode; c?: string; sub?: React.ReactNode; big?: boolean; bg?: React.ReactNode }) {
  return (
    <div className="kpi" style={{ padding: '8px 14px', minWidth: 0 }}>
      {bg}
      <div className="k-lbl">{k}</div>
      <div className={`big-num ${c ?? ''}`} style={{ fontSize: big ? 30 : 19, marginTop: 2 }}>{v}</div>
      {sub && <div className="dim2" style={{ fontSize: 10, marginTop: 2 }}>{sub}</div>}
    </div>
  );
}

export function BotPage() {
  const tick = useStore((s) => s.ordersTick);
  const { data: d, reload } = usePoll<any>('/bot/summary', 10_000, [tick]);
  const demo = useDemo();
  const tradeSeries = useMemo(() => {
    if (!d?.trades?.length) return [];
    const asc = [...d.trades].reverse();
    let cum = 0, lastT = 0;
    const bars: { t: number; v: number }[] = [], line: { t: number; v: number }[] = [];
    for (const t of asc) {
      const time = Math.max(t.closed, lastT + 1000); lastT = time;
      cum += t.pnl / d.startingCash;
      bars.push({ t: time, v: t.ret ?? 0 }); line.push({ t: time, v: cum });
    }
    return [{ name: 'trade %', type: 'hist' as const, data: bars, scale: 'left' as const }, { name: 'cumulative', type: 'line' as const, color: '#ff8f1f', data: line }];
  }, [d]);
  const eqSeries = useMemo(() => (d?.equityCurve?.length ? [{ name: 'equity', type: 'area' as const, color: '#3a8dff', data: d.equityCurve.map((r: any) => ({ t: r.ts, v: r.equity })) }] : []), [d]);
  if (!d) return <div className="empty">loading paper ledger…</div>;
  const s = d.stats;
  const act = (id: string, a: string) => void post(`/bot/strategy/${id}/${a}`).then(reload);
  return (
    <div className="page" style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
      {demo ? (
        <div className="panel dim" style={{ flex: 'none', padding: '8px 12px', fontSize: 11.5, lineHeight: 1.5 }}>
          <span><b style={{ color: '#fff' }}>This demo places no trades.</b> It watches live prices and shows every setup its strategies find, but nothing is bought or sold, not even on paper, so the account below stays at its starting balance. Run AXON on your own computer to paper-trade.</span>
        </div>
      ) : null}
      <div className="panel" style={{ flex: 'none' }}>
        <div className="ph"><span className="ttl">Bot performance · paper account</span><div className="sp"><span className="dim2">started with {usd(d.startingCash, 0)} · as of {tUtc(d.asOf)}Z · live, updates on every fill</span></div></div>
        <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1.4fr) repeat(7, minmax(0,1fr))' }}>
          <Kpi big k="Account return" v={pct(d.ret)} c={cls(d.ret)} sub={<>equity {usd(d.equity, 2)}</>} bg={<KpiSpark pts={(d.equityCurve ?? []).map((r: any) => r.equity)} up={d.ret >= 0} />} />
          <Kpi k="Realized P&L" v={usd(d.realized)} c={cls(d.realized)} sub={`fees paid ${usd(d.fees)}`} />
          <Kpi k="Open P&L" v={usd(d.unrealized)} c={cls(d.unrealized)} sub={`${d.open.length} open position(s)`} />
          <Kpi k="Trades" v={s.trades} sub={`${s.wins} won · ${s.losses} lost`} />
          <Kpi k="Win rate" v={ok(s.winRate) ? pct(s.winRate, 0, false) : '—'} c={ok(s.winRate) ? (s.winRate >= 0.5 ? 'up' : 'dn') : ''} />
          <Kpi k="Avg trade" v={pct(s.avgRet)} c={cls(s.avgRet)} sub={`per trade, after fees`} />
          <Kpi k="Best / worst" v={<span style={{ fontSize: 15 }}><span className="up">{pct(s.best)}</span> / <span className="dn">{pct(s.worst)}</span></span>} />
          <Kpi k="Max drawdown" v={ok(d.maxDrawdown) ? pct(-Math.abs(d.maxDrawdown), 2) : '—'} c="dn" sub="from equity snapshots" />
        </div>
      </div>

      {demo ? null : <AwayReport />}
      <TodayPanel />
      {demo ? null : <Readiness d={d} />}

      <div style={{ display: 'grid', gridTemplateColumns: '1.3fr 1fr', gap: 6, height: 210, flex: 'none' }}>
        <div className="panel"><div className="ph"><span className="ttl">Every trade</span><div className="sp"><span className="legend-chip"><i style={{ background: '#19d68e' }} />trade % (left)</span><span className="legend-chip"><i style={{ background: '#ff8f1f' }} />cumulative account % (right)</span></div></div>
          <div style={{ flex: 1, minHeight: 0, padding: 4 }}>{tradeSeries.length ? <MiniChart series={tradeSeries} percent pctDigits={2} /> : <div className="empty">{demo ? 'This demo places no trades.' : 'No closed trades yet. The bot only trades when a strategy signal passes scoring and every risk check.'}</div>}</div></div>
        <div className="panel"><div className="ph"><span className="ttl">Equity</span></div>
          <div style={{ flex: 1, minHeight: 0, padding: 4 }}>{eqSeries.length ? <MiniChart series={eqSeries} /> : <div className="empty">No equity snapshots yet.</div>}</div></div>
      </div>

      {d.open.length > 0 && (
        <div className="panel" style={{ flex: 'none' }}>
          <div className="ph"><span className="ttl">Holding now</span></div>
          <table className="t"><thead><tr><th>Asset</th><th>Strategy</th><th>Bought</th><th className="r">Qty</th><th className="r">Entry</th><th className="r">Now</th><th className="r">Open %</th><th className="r">Open P&amp;L</th><th className="r">Stop</th><th className="r">Target</th><th>Time limit</th></tr></thead>
            <tbody>{d.open.map((p: any) => (
              <tr key={p.id} style={{ cursor: 'pointer' }} onClick={() => { select(p.instrument); goto('CHART'); }}>
                <td><b className="amb">{p.asset}</b> <span className={`b ${legs(p.side).inCls}`} style={{ fontSize: 9 }}>{p.side === 'short' ? 'SHORT' : 'LONG'}</span></td><td className="dim">{p.strategy}</td><td>{dUtc(p.opened_at)}</td><td className="r">{qty(p.qty)}</td><td className="r">{px(p.entry_price)}</td><td className="r" style={{ color: '#fff' }}>{px(p.mark)}</td>
                <td className="r"><span className="hc" style={heat(p.uret, 0.02)}>{pct(p.uret)}</span></td><td className={`r ${cls(p.upnl)}`}>{usd(p.upnl)}</td><td className={`r ${p.meta?.lockStop != null ? 'up' : 'dn'}`} title={p.meta?.lockStop != null ? `raised from ${px(p.stop)} to lock in profit` : undefined}>{px(p.meta?.lockStop ?? p.stop)}{p.meta?.lockStop != null ? ' ▲' : ''}</td><td className="r up">{px(p.take_profit)}</td><td className="dim">{timeCell(p)}</td>
              </tr>))}</tbody></table>
        </div>
      )}

      <div className="panel" style={{ flex: 'none' }}>
        <div className="ph"><span className="ttl">Trade journal · BUY → SELL (long) · SHORT → COVER (short)</span><div className="sp"><span className="dim2">return % is net of both fees · verdict = what the review did to the strategy after this trade</span></div></div>
        <table className="t">
          <thead><tr><th>Asset</th><th>In</th><th>Out</th><th>Held</th><th>Why it closed</th><th className="r">Return</th><th className="r">P&amp;L</th><th className="r">Fees</th><th>Review</th></tr></thead>
          <tbody>
            {d.trades.length === 0 && <tr><td colSpan={9} className="dim2" style={{ padding: 12 }}>No closed trades yet.</td></tr>}
            {d.trades.map((t: any) => (
              <tr key={t.id} style={{ cursor: 'pointer' }} onClick={() => { select(t.instrument); goto('CHART'); }} title={`MFE ${pct(t.mfe)} · MAE ${pct(t.mae)} · click to chart`}>
                <td><b className="amb">{t.asset}</b> <span className="dim2" style={{ fontSize: 10 }} title={t.strategy}>{String(t.strategy).split('@')[0].replace(/_/g, ' ')}</span></td>
                <td><span className={`b ${legs(t.side).inCls}`} style={{ marginRight: 5 }}>{legs(t.side).in}</span><b style={{ color: '#fff' }}>{px(t.entry)}</b> <span className="dim2" title={`${qty(t.qty)} units · ${t.entryType === 'limit' ? 'limit' : 'market'} order`}>{dUtc(t.opened).slice(5)}</span></td>
                <td><span className={`b ${legs(t.side).outCls}`} style={{ marginRight: 5 }}>{legs(t.side).out}</span><b style={{ color: '#fff' }}>{px(t.exit)}</b> <span className="dim2" title={`${t.exitType === 'limit' ? 'limit' : 'market'} order`}>{tUtc(t.closed, false)}</span></td>
                <td className="dim">{dur(t.holdMs)}</td>
                <td>{REASON[t.reason] ?? t.reason}</td>
                <td className="r"><span className="hc" style={heat(t.ret, 0.01)}>{pct(t.ret)}</span></td>
                <td className={`r ${cls(t.pnl)}`} style={{ fontWeight: 700 }}>{usd(t.pnl)}</td>
                <td className="r dim">{usd(t.fees)}</td>
                <td title={t.review ? t.review.reasons.join('\n') : 'review pending'} style={{ maxWidth: 220 }} className="ell">{t.review ? <><Badge s={VERDICT[t.review.verdict].s}>{VERDICT[t.review.verdict].label}</Badge> <span className="dim2" style={{ fontSize: 10.5 }}>{t.review.reasons[0]}</span></> : <span className="dim2">reviewing…</span>}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      <div className="panel" style={{ flex: 'none' }}>
        <div className="ph"><span className="ttl">Strategies · per-trade review ({d.review.version})</span><div className="sp">
          <label style={{ display: 'flex', gap: 5, alignItems: 'center', cursor: 'pointer' }} title="When on, a strategy that passes the promotion test starts paper-trading without waiting for you. New settings always wait here for your approval, because research finds them on one coin at a time and they would apply to every coin.">
            <input type="checkbox" checked={d.review.autoApply} onChange={(e) => void post('/bot/auto-apply', { on: e.target.checked }).then(reload)} /> auto-promote strategies
          </label>
        </div></div>
        <table className="t">
          <thead><tr><th>Strategy</th><th>Status</th><th title="adaptive-v1: shrinks 25% after a loss, grows back after a win; never above normal">Bet size</th><th className="r">Trades</th><th className="r">Win</th><th className="r">P&amp;L</th><th className="r">Avg trade</th><th className="r">PF</th><th>Last review</th><th>Watch</th><th></th></tr></thead>
          <tbody>{[...d.strategies].sort((a: any, b: any) => STAGE_ORDER(a.stage) - STAGE_ORDER(b.stage)).map((st: any) => (
            <tr key={st.id}>
              <td><b className="amb">{st.id}</b><span className="dim2">@{st.version}</span></td>
              <td>{st.stage === 'retired' ? <Badge s="rejected">retired</Badge> : st.stage === 'paper' ? <Badge s="ok">{demo ? 'signals' : 'trading'}</Badge> : <Badge s="pending">{st.stage}</Badge>}</td>
              <td style={{ minWidth: 90 }} title={st.sizeReason ? `share of the normal risk-policy size this strategy bets next trade. ${st.sizeReason}` : 'share of the normal risk-policy size this strategy bets next trade; a buy outside the ten most traded coins gets half of it'}><div style={{ display: 'flex', alignItems: 'center', gap: 6 }}><div className="pbar" style={{ width: 46, marginTop: 0 }}><i style={{ width: `${Math.round((st.size ?? 1) * 100)}%`, background: (st.size ?? 1) < 0.5 ? 'linear-gradient(90deg,#c0392b,#ff4d61)' : undefined }} /></div><b style={{ color: '#fff' }}>{Math.round((st.size ?? 1) * 100)}%</b></div></td>
              <td className="r">{st.trades}</td><td className="r">{ok(st.winRate) ? pct(st.winRate, 0, false) : '—'}</td>
              <td className={`r ${cls(st.pnl)}`} style={{ fontWeight: 700 }}>{usd(st.pnl)}</td>
              <td className="r"><span className="hc" style={heat(st.avgRet, 0.01)}>{pct(st.avgRet)}</span></td>
              <td className="r">{ok(st.profitFactor) ? num(st.profitFactor, 2) : '—'}</td>
              <td style={{ whiteSpace: 'normal', maxWidth: 260, fontSize: 10.5 }}>{st.lastReview ? <><Badge s={VERDICT[st.lastReview.verdict].s}>{VERDICT[st.lastReview.verdict].label}</Badge> <span className="dim">{st.lastReview.reasons.join('; ')}</span></> : <span className="dim2">no trades yet</span>}</td>
              <td style={{ whiteSpace: 'normal', maxWidth: 200, fontSize: 10.5 }} className={st.atRisk.length ? 'warn' : 'dim2'}>{st.atRisk.length ? st.atRisk.join('; ') : `${st.robust ? '' : `${st.versionRecord.consecLosses} loss streak · `}${st.versionRecord.trades}/${st.judgeAt ?? d.review.rules.minTrades} trades to judge`}</td>
              <td className="nowrap">
                {st.pendingProposals.map((p: any) => <span key={p.id} style={{ marginRight: 6 }} title={`${JSON.stringify(p.params)}${p.evidence?.asset ? `. Found on ${p.evidence.asset} alone; it would apply to every coin.` : ''}`}><button onClick={() => void post(`/research/proposals/${p.id}/approve`, { note: 'approved on BOT' }).then(reload)}>{p.evidence?.asset ? `apply (found on ${p.evidence.asset})` : 'apply improvement'}</button><button onClick={() => void post(`/research/proposals/${p.id}/reject`, { note: 'rejected on BOT' }).then(reload)}>✕</button></span>)}
                {st.stage === 'research' ? <button title="Not yet through the walk-forward test. Trading it now skips that evidence bar." onClick={() => { if (confirm(`Start paper-trading ${st.id}? It has not passed the walk-forward test yet.`)) act(st.id, 'reactivate'); }}>trade it</button>
                  : st.stage === 'retired' ? <button title="Starts a fresh judging window: earlier trades stop counting toward the streak and sample rules (the all-time loss cap still applies)." onClick={() => act(st.id, 'reactivate')}>reactivate</button> : <button className="danger" onClick={() => { if (confirm(`Retire ${st.id}? It stops opening new trades until you reactivate it.`)) act(st.id, 'retire'); }}>retire</button>}
              </td>
            </tr>))}</tbody>
        </table>
        <div className="note" style={{ padding: '4px 8px' }}>
          After every closed trade the strategy adapts. <b className="amb">Bet size</b> moves every trade: 25% smaller after a loss, 25% bigger after a win, never above the normal size or below 25%. <b className="dn">Retire</b> if: all-time loss over {pct(d.review.lossCapPct ?? d.review.rules.maxLossPct, 1, false)} of starting cash, or {d.review.rules.maxConsecLosses} losses in a row, or after {d.review.rules.minTrades}+ trades a negative average with profit factor under {d.review.rules.maxProfitFactor}.{d.review.rules.robust ? <> A strategy whose year-long test is solid, counting only trades the market pause allows, skips the losing-streak rule and is judged after {d.review.rules.robust.minTrades}+ trades with profit factor under {d.review.rules.robust.maxProfitFactor}, because 4 losses in 5 is normal for a strategy that wins big but rarely. Only you can switch a strategy back on once the review or you retired it.</> : null}
          Otherwise it runs a fresh walk-forward on that coin; <b className="blue">Improve</b> only if new parameters clear the bar out of sample ({d.review.rules.oosMinTrades}+ trades, positive expectancy, PF over {d.review.rules.oosMinPf}). One trade alone never changes a strategy: that would be fitting to noise.
        </div>
      </div>

      <DeepPanel />
      <ShadowPanel />

      <div className="panel" style={{ flex: 'none' }}>
        <div className="ph"><span className="ttl">Every buy and sell (fills)</span></div>
        <table className="t">
          <thead><tr><th>Time (UTC)</th><th>Side</th><th>Asset</th><th className="r">Qty</th><th className="r">Price</th><th className="r">Value</th><th className="r">Fee</th><th>Liquidity</th><th>Order</th><th>Strategy</th></tr></thead>
          <tbody>{d.fills.map((f: any, i: number) => (
            <tr key={i}>
              <td>{dUtc(f.ts)}:{new Date(f.ts).toISOString().slice(17, 19)}</td>
              <td><span className={`b ${fillLeg(f.side, f.intent).c}`}>{fillLeg(f.side, f.intent).t}</span></td>
              <td><b className="amb">{sym(f.instrument).replace('-USD', '')}</b></td>
              <td className="r">{qty(f.qty)}</td><td className="r" style={{ color: '#fff' }}>{px(f.price)}</td><td className="r">{usd(f.price * f.qty)}</td><td className="r dim">{usd(f.fee)}</td>
              <td className={f.liquidity === 'maker' ? 'blue' : 'dim'}>{f.liquidity ?? '—'}</td><td className="dim">{f.intent} · {f.type === 'limit' ? 'LMT' : 'MKT'}</td><td className="dim2">{f.strategy ?? '—'}</td>
            </tr>))}</tbody>
        </table>
      </div>
    </div>
  );
}

/** The bar the paper bot has to clear before real money is even worth discussing. Live trading is not built. */
const RULE_LABEL: Record<string, string> = {
  traded: 'taken (real trade)', signals_only: 'signal only (demo)', regime: 'wrong market type', score: 'score under 60', expired: 'too late to route', no_book: 'no order book',
  price_moved: 'price already moved', not_routed: 'execution paused',
};
const ruleLabel = (r: string) => RULE_LABEL[r] ?? (r.startsWith('risk:') ? `risk: ${r.slice(5).split('+').map((x) => x.replace(/_/g, ' ')).join(' + ')}` : r.replace(/_/g, ' '));

const R_ = (x: number | null | undefined) => (ok(x) ? `${x > 0 ? '+' : ''}${x.toFixed(2)}R` : '—');
const VERDICT_DEEP: Record<string, { s: string; label: string; tip: string }> = {
  robust: { s: 'ok', label: 'WINS', tip: 'Made money in both halves of the history and beat random entries with the same stops' },
  negative: { s: 'rejected', label: 'LOSES', tip: 'Lost money in both halves of the history' },
  mixed: { s: 'pending', label: 'MIXED', tip: 'Made money in one half only, or no better than random entries' },
  thin: { s: 'idle', label: 'FEW', tip: 'Too few trades in a half to judge' },
};
/** Long-history test: every strategy replayed over a year of bars per coin, split in halves, against random entries. */
function DeepPanel() {
  const { data: d } = usePoll<any>('/research/deep', 60_000);
  const demo = useDemo();
  if (!d) return null;
  const span = (tf: string) => d.coverage?.[tf] ? `${Math.round((d.coverage[tf].to - d.coverage[tf].from) / 86_400_000)}d` : '—';
  const halfCell = (h: any) => <td className="r">{h ? <><b className={cls(h.avgR)}>{R_(h.avgR)}</b><span className="dim2"> · {h.n}</span></> : <span className="dim2">—</span>}</td>;
  const next = (x: any) => {
    if (x.stage === 'paper') return x.demote ? <span className="dn">retiring</span> : <span className="dim2">live</span>;
    if (x.path === 'blocked') return <span className="dim2" title={x.why}>kept out</span>;
    if (x.path === 'pending') return <span className="dim2" title={x.why}>re-checking history</span>;
    if (x.path === 'fast') return x.ready ? <Badge s="ok">{'promoting'}</Badge>
      : <span className="dim" title={x.why}>{x.stage === 'retired' ? 'needs new winning shadow trades' : 'held back by shadow'}</span>;
    return <span className="dim2">needs shadow record</span>;
  };
  return (
    <div className="panel" style={{ flex: 'none' }}>
      <div className="ph"><span className="ttl">Year-long test · every strategy replayed on {d.coverage?.['5m']?.coins ?? 0} coins: 5m/15m over {span('5m')}, 1h over {span('1h')}</span>
        <div className="sp dim2">{d.asOf ? <>run {dUtc(d.asOf)} UTC · {d.venue} fees · refreshed daily</> : 'first run pending'}</div></div>
      <table className="t">
        <thead><tr><th>Strategy</th><th>Status</th><th title="the year-long verdict">Verdict</th>
          <th className="r" title="average result per trade in the first half of the history, in R (1R = the amount the trade risked), and trade count">First half</th>
          <th className="r" title="the same for the second half">Second half</th>
          <th className="r" title="how much better than random entries with the same direction, stops, targets and hold time, per half">vs random</th>
          <th className="r" title="profit factor: gross wins / gross losses over the whole history">PF</th><th className="r" title="coins where it made money">Coins up</th><th>Next</th></tr></thead>
        <tbody>{(d.strategies ?? []).map((x: any) => {
          const v = x.verdict ? VERDICT_DEEP[x.verdict] : null;
          return (
            <tr key={x.id} title={x.why ?? x.reason ?? ''}><td><b className="amb">{x.id}</b> <span className="dim2">{x.tf}</span></td>
              <td>{x.stage === 'paper' ? <Badge s="ok">{demo ? 'signals' : 'trading'}</Badge> : <Badge s={x.stage === 'retired' ? 'rejected' : 'pending'}>{x.stage}</Badge>}</td>
              <td>{v ? <span title={v.tip}><Badge s={v.s}>{v.label}</Badge></span> : <span className="dim2">{x.stale ? 'params changed: re-testing' : 'not yet'}</span>}</td>
              {halfCell(x.halves?.[0])}{halfCell(x.halves?.[1])}
              <td className="r">{x.edge ? <><span className={cls(x.edge[0])}>{R_(x.edge[0])}</span><span className="dim2"> / </span><span className={cls(x.edge[1])}>{R_(x.edge[1])}</span></> : '—'}</td>
              <td className="r">{ok(x.pf) ? num(x.pf, 2) : '—'}</td><td className="r">{x.positiveCoins != null ? `${x.positiveCoins}/${x.coins}` : '—'}</td>
              <td style={{ fontSize: 10.5 }}>{next(x)}</td></tr>);
        })}</tbody>
      </table>
      <div className="note" style={{ padding: '4px 8px' }}>
        Three weeks of shadow trades can't tell skill from luck, so every strategy is also replayed with its live code over the long history (the exact entries, stops, cost floor and time-exit rule, at {d.venue ?? 'venue'} fees), split into two halves.
        WINS means it made money in both halves, beat random entries with the same stops in both, and had profit factor {d.rules?.minPf}+ on {d.rules?.minPositiveCoins}+ coins: it goes live at once unless {d.use?.vetoShadowTrades}+ shadow trades already average a loss. If the bot retired it, it comes back only after {d.use?.vetoShadowTrades}+ new shadow trades that average a win; if you or the trade review switched it off, it stays off until you switch it back on.
        LOSES means it lost in both halves: it never goes live, and a live one is retired unless its shadow record clearly wins.
        Random shorts made money in these bear-market years, which is why "vs random" matters.
      </div>
    </div>
  );
}

/** Shadow trades: every signal followed as if taken. Real outcomes only; the table stays empty until signals close. */
function ShadowPanel() {
  const { data: s } = usePoll<any>('/shadow/stats?days=7', 30_000);
  const demo = useDemo();
  if (!s) return null;
  const promo = new Map<string, any>((s.promotion ?? []).map((p: any) => [p.id, p]));
  const t = s.totals, R = s.rules, D = s.demotionRules, tf = s.totalsOther, fc = s.otherCosts, other: string = s.otherVenue ?? 'futures';
  const demotion = new Map<string, any>((s.demotion ?? []).map((d: any) => [d.id, d]));
  const futTitle = fc ? `The same shadow trades costed as ${other === 'spot' ? 'spot' : 'perpetual futures'}: ${(fc.makerFee * 100).toFixed(2)}% maker / ${(fc.takerFee * 100).toFixed(2)}% taker, ${other === 'spot' ? 'a modelled borrow fee on shorts' : 'no borrow fee, Kraken hourly funding'}. Comparison only: AXON trades ${s.venue}.` : '';
  const futCell = (x: any) => <td className="r" title={futTitle}>{x?.closed ? <><b className={cls(x.avgRet)}>{pct(x.avgRet)}</b><span className="dim2"> · PF {ok(x.profitFactor) ? num(x.profitFactor, 2) : '—'}</span></> : <span className="dim2">—</span>}</td>;
  const cell = (x: any) => <>
    <td className="r">{x.signals}</td><td className="r">{x.closed}{x.open ? <span className="dim2"> +{x.open}</span> : null}</td>
    <td className="r">{ok(x.winRate) ? pct(x.winRate, 0, false) : '—'}</td>
    <td className={`r ${cls(x.avgRet)}`} style={{ fontWeight: 700 }}>{ok(x.avgRet) ? pct(x.avgRet) : '—'}</td>
    <td className="r">{ok(x.profitFactor) ? num(x.profitFactor, 2) : '—'}</td></>;
  return (
    <div className="panel" style={{ flex: 'none' }}>
      <div className="ph"><span className="ttl">Shadow trades · every signal followed as if taken · last {s.days} days</span>
        <div className="sp dim2">{t.signals} followed · {t.closed} finished · {ok(t.winRate) ? pct(t.winRate, 0, false) : '—'} win · avg {ok(t.avgRet) ? pct(t.avgRet) : '—'}/trade after fees{tf?.closed ? <span title={futTitle}> · at {other} fees {pct(tf.avgRet)}/trade</span> : null}</div></div>
      <div style={{ display: 'grid', gridTemplateColumns: '1.35fr 1fr', gap: 0 }}>
        <table className="t">
          <thead><tr><th>Strategy</th><th>Status</th><th className="r" title="signals followed">Signals</th><th className="r" title="finished (+ still open)">Done</th><th className="r">Win</th><th className="r" title={`average net return per trade, after ${s.venue} fees${s.venue === 'futures' ? ' and funding' : ''}`}>Avg</th><th className="r">PF</th><th className="r" title={futTitle}>{other === 'spot' ? 'Spot' : 'Futures'}</th><th title="walk-forward results pooled across coins, last 14 days">History test</th><th title={`Needs ${R.minTrades}+ shadow trades, profit factor ${R.minProfitFactor}+, positive average, and a positive history test on ${R.minResearchAssets}+ coins`}>To go live</th></tr></thead>
          <tbody>{s.byStrategy.map((x: any) => {
            const p = promo.get(x.id);
            return (
              <tr key={x.id}><td><b className="amb">{x.id}</b></td>
                <td>{x.stage === 'paper' ? <Badge s="ok">{demo ? 'signals' : 'trading'}</Badge> : <Badge s={x.stage === 'retired' ? 'rejected' : 'pending'}>{x.stage}</Badge>}</td>
                {cell(x)}
                {futCell(x.other)}
                <td className="dim" style={{ fontSize: 10.5 }}>{x.research.assets ? <>PF <b className={(x.research.profitFactor ?? 0) >= 1 ? 'up' : 'dn'}>{num(x.research.profitFactor, 2)}</b> · {x.research.assets} coins</> : 'not yet'}</td>
                <td style={{ fontSize: 10.5 }}>{x.stage === 'paper' ? <span className="dim2" title={D ? `Retired automatically if ${D.minTrades}+ shadow trades since approval average a loss with profit factor under ${D.maxProfitFactor}` : ''}>live{demotion.get(x.id) ? ` · ${demotion.get(x.id).shadow.closed}/${D.minTrades} checked` : ''}</span> : p?.ready ? <Badge s="ok">{s.autoApply ? 'promoting' : 'ready: approve'}</Badge> : p?.path === 'blocked' || p?.path === 'pending' ? <span className="dim2" title={p.why}>{p.path === 'pending' ? 're-checking history' : 'kept out'}</span>
                  : <span className="dim" title={p?.why}>{p?.shadow.closed ?? 0}/{R.minTrades} trades</span>}</td>
              </tr>);
          })}
          {!s.byStrategy.length && <tr><td colSpan={10} className="dim2">No signals yet. Every strategy is checked on each closed 5m, 15m and 1h bar; rows appear as they fire.</td></tr>}</tbody>
        </table>
        <table className="t" style={{ borderLeft: '1px solid var(--line, #1c232c)' }}>
          <thead><tr><th>What the bot did</th><th className="r">Signals</th><th className="r">Done</th><th className="r">Win</th><th className="r">Avg</th><th className="r">PF</th><th>Verdict</th></tr></thead>
          <tbody>{s.byBlock.map((x: any) => (
            <tr key={x.rule}><td>{ruleLabel(x.rule)}</td>{cell(x)}
              <td style={{ fontSize: 10.5 }}>{x.rule === 'traded' ? <span className="dim2">real trades</span> : x.rule === 'signals_only' ? <span className="dim2">not blocked</span> : x.closed < 10 ? <span className="dim2">too few yet</span>
                : (x.avgRet ?? 0) < 0 ? <span className="up">block saved money</span> : <span className="dn">block cost money</span>}</td></tr>))}
          {!s.byBlock.length && <tr><td colSpan={7} className="dim2">Nothing blocked or taken yet.</td></tr>}</tbody>
        </table>
      </div>
      <div className="note" style={{ padding: '4px 8px' }}>
        Every signal, including blocked ones and strategies not yet allowed to trade, is followed on real closed bars with the backtest's rules
        ({s.costs.style} entry at the signal close, stop first, take-profit only on a trade-through, time stop; {s.venue} fees {pct(s.costs.makerFee, 2, false)} maker / {pct(s.costs.takerFee, 2, false)} taker, {s.costs.slippageBps} bps slippage, {s.venue === 'futures' ? 'Kraken hourly funding' : 'borrow on shorts'}). Nothing is ordered.
        A research or retired strategy goes live after {R.minTrades}+ shadow trades with profit factor {R.minProfitFactor}+ and a positive average, plus a positive history test across {R.minResearchAssets}+ coins, unless you or the trade review switched it off (then only you can switch it back on) or the year-long test says it loses.
        {D ? <> A trading strategy is retired once {D.minTrades}+ shadow trades since it went live average a loss with profit factor under {D.maxProfitFactor} (unless its history test says it wins).</> : null}
        Auto-apply is <b className={s.autoApply ? 'up' : 'dim'}>{s.autoApply ? 'on: promotions happen by themselves' : 'off: promotions wait for "trade it"'}</b>.
      </div>
    </div>
  );
}

function Readiness({ d }: { d: any }) {
  const s = d.stats;
  const first = d.trades.length ? Math.min(...d.trades.map((t: any) => t.opened)) : null;
  const days = first ? (Date.now() - first) / 86_400_000 : 0;
  const pf = Number.isFinite(s.profitFactor) ? s.profitFactor : s.trades && s.losses === 0 ? Infinity : 0;
  const rows = [
    { k: 'Closed trades', need: '100+', v: s.trades, prog: Math.min(1, s.trades / 100), ok: s.trades >= 100, show: `${s.trades}` },
    { k: 'Profit after fees', need: '> $0', v: d.realized, prog: d.realized > 0 ? 1 : 0, ok: d.realized > 0, show: usd(d.realized) },
    { k: 'Profit factor', need: '1.3+', v: pf, prog: Math.min(1, (pf || 0) / 1.3), ok: pf >= 1.3, show: Number.isFinite(pf) ? num(pf, 2) : '∞' },
    { k: 'Max drawdown', need: '≤ 10%', v: d.maxDrawdown, prog: d.maxDrawdown == null ? 0 : d.maxDrawdown <= 0.1 ? 1 : 0.1 / d.maxDrawdown, ok: d.maxDrawdown != null && d.maxDrawdown <= 0.1, show: d.maxDrawdown == null ? '—' : pct(d.maxDrawdown, 1, false) },
    { k: 'Days of trading', need: '30+', v: days, prog: Math.min(1, days / 30), ok: days >= 30, show: days.toFixed(1) },
  ];
  const met = rows.filter((r) => r.ok).length;
  const ready = met === rows.length;
  return (
    <div className="panel" style={{ flex: 'none' }}>
      <div className="ph"><span className="ttl">Ready for real money?</span><div className="sp"><span className="dim2">live trading stays off (it isn't built) until every box is green and you ask for it</span></div></div>
      <div className="ready">
        <div className={`ready-verdict ${ready ? 'up' : 'dn'}`}><div className="big-num" style={{ fontSize: 24 }}>{ready ? 'READY' : 'NOT YET'}</div><div className="dim2">{met}/{rows.length} met</div></div>
        {rows.map((r) => (
          <div key={r.k} className="ready-row">
            <div className="k-lbl">{r.k} <span className="dim2" style={{ textTransform: 'none' }}>need {r.need}</span></div>
            <div style={{ display: 'flex', alignItems: 'baseline', gap: 6 }}><b className={r.ok ? 'up' : ''} style={{ fontSize: 15, color: r.ok ? undefined : '#fff' }}>{r.show}</b><span className={r.ok ? 'up' : 'dn'}>{r.ok ? '✓' : '✗'}</span></div>
            <div className="pbar"><i style={{ width: `${Math.round(Math.max(0, Math.min(1, r.prog)) * 100)}%`, background: r.ok ? undefined : 'linear-gradient(90deg,#7a3f08,#ff8f1f)' }} /></div>
          </div>
        ))}
      </div>
    </div>
  );
}

/** "While you were away": what the bot did since you last had BOT open (or the last 8 / 24 hours). */
/** The market-breadth skip reason in a few words (the pause note above the table explains it; the full text is the
 *  cell's tooltip). Any other reason is shown as it is. */
const shortWhy = (r: string) => {
  const m = r.match(/^market too (?:weak|strong to short): (\d+%) of \d+ coins above their 50-day average \((needs|shorts need under) (\d+%)\)/);
  return m ? <span className="nowrap">market pause <span className="dim2">({m[1]} up, {m[2]} {m[3]})</span></span> : r;
};

/** Today's setups from the live strategies, what became of each and why, and how often they fire. Times are your local time. */
const RESULT: Record<string, { s: string; label: string }> = {
  traded: { s: 'ok', label: 'TRADED' }, refused: { s: 'rejected', label: 'REFUSED' }, skipped: { s: 'idle', label: 'SKIPPED' },
  unfilled: { s: 'pending', label: 'NOT FILLED' }, deciding: { s: 'running', label: 'DECIDING' }, signal: { s: 'ok', label: 'SIGNAL' },
};
const hm = (ms: number | null | undefined) => (ms ? new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '—');
const riskWhy = (r: string) => r.split('; ').map((x) => x.replace(/^[a-z_]+: /, '')).join('; ');
function TodayPanel() {
  const [since] = useState(() => { const m = new Date(); m.setHours(0, 0, 0, 0); return m.getTime(); });
  const { data: d } = usePoll<any>(`/bot/today?since=${since}&tz=${new Date().getTimezoneOffset()}`, 30_000);
  const demo = useDemo();
  if (!d) return null;
  const ids = d.live.map((s: any) => s.id).join(' + ') || 'none';
  const days: { d: string; n: number }[] = d.recent?.days ?? [];
  const max = Math.max(1, ...days.map((x) => x.n));
  const week = days.slice(-8, -1).reduce((a, x) => a + x.n, 0);
  const since_ = (x: any) => {
    if (x.result === 'traded' && x.pnl != null) return <b className={cls(x.pnl)}>{usd(x.pnl)}</b>;
    const sh = x.shadow;
    if (!sh) return <span className="dim2">—</span>;
    if (sh.status === 'pending') return <span className="dim2">waiting to fill</span>;
    if (sh.status === 'missed') return <span className="dim2">price never came back to fill</span>;
    if (sh.status === 'void') return <span className="dim2">void</span>;
    if (sh.status === 'closed') return <><b className={cls(sh.r)}>{R_(sh.r)}</b> <span className="dim2">{String(sh.exitReason ?? '').replace(/_/g, ' ')}</span></>;
    return sh.r != null ? <><b className={cls(sh.r)}>{R_(sh.r)}</b> <span className="dim2">now</span></> : <span className="dim2">open</span>;
  };
  const shorting = d.live.some((s: any) => s.direction === 'short'), buying = d.live.some((s: any) => s.direction !== 'short');
  return (
    <div className="panel" style={{ flex: 'none' }}>
      <div className="ph"><span className="ttl" title="every signal the live strategies fired since midnight your time, and what became of it">Today · setups and what happened</span>
        <MarketGate m={d.market} shorting={shorting} demo={demo} />
        <div className="sp dim2" title={`live strategies: ${ids}; times are your local time`}>{d.coins} coins · checked {hm(d.lastCheck)} · next {hm(d.nextCheck)}</div></div>
      {d.market && !d.market.open ? (
        <div className="dim" style={{ padding: '7px 12px', fontSize: 11.5, lineHeight: 1.5, borderBottom: '1px solid var(--line, #1c232c)' }}>
          <b style={{ color: '#fff' }}>{demo ? 'Buy setups are paused.' : 'New buys are paused.'}</b> Only {pct(d.market.above50, 0, false)} of the coins are above their 50-day average{d.market.asOf != null ? ' at the last full reading (the hourly bars are still loading)' : ''}, and {demo ? 'buy setups count again' : 'the bot buys again'} once {pct(d.market.needs, 0, false)} are.{shorting && !demo ? ' Until then it may still short.' : ''}{' '}
          Setups still show below and are followed as if taken, so you can see what the pause skipped.{demo ? '' : ' Open trades are managed as usual.'}
        </div>
      ) : null}
      <GateRecord g={d.gate} />
      {d.fullBets && buying && !demo ? (
        <div className="dim" style={{ padding: '7px 12px', fontSize: 11.5, lineHeight: 1.5, borderBottom: '1px solid var(--line, #1c232c)' }}
          title={`Ranked by dollars traded on Coinbase over 30 days, updated at midnight UTC. In replays back to 2018, buys in the ten most traded coins earned more per trade than buys in the rest.${d.fullBets.stale ? ' This is the last full list: the hourly bars are still loading.' : ''}`}>
          {d.market && !d.market.open ? 'When buying resumes, buys' : 'Buys'} in the {d.fullBets.coins.length} most traded coins get a strategy's whole bet (its bet size is below): <b style={{ color: '#fff' }}>{d.fullBets.coins.join(', ')}</b>. Buys in the others get {d.fullBets.elsewhere === 0.5 ? 'half of it' : `${pct(d.fullBets.elsewhere, 0, false)} of it`}.
        </div>
      ) : null}
      <div style={{ display: 'grid', gridTemplateColumns: 'minmax(0,1.6fr) minmax(0,1fr)', gap: 0 }}>
        <div style={{ minWidth: 0, overflowX: 'auto' }}>{/* a narrow window scrolls the table instead of spilling it over the chart */}
          {d.setups.length ? (
            <table className="t">
              <thead><tr><th>Time</th><th>Strategy</th><th>Coin</th><th>Result</th><th>Why</th><th className="r" title="the signal followed as if taken (shadow trade): result in R, where 1R is the distance from entry to stop; or the real P&L if it traded">Since then</th></tr></thead>
              <tbody>{d.setups.map((x: any) => (
                <tr key={x.id} onClick={x.positionId ? () => goto('TRADES') : undefined} style={x.positionId ? { cursor: 'pointer' } : undefined}>
                  <td className="nowrap">{hm(x.ts)}</td><td><b className="amb">{x.strategy}</b></td>
                  <td><b>{x.asset}</b>{x.direction === 'short' ? <span className="dn"> short</span> : null}</td>
                  <td><Badge s={RESULT[x.result]?.s ?? 'idle'}>{RESULT[x.result]?.label ?? x.result}</Badge></td>
                  <td style={{ whiteSpace: 'normal', fontSize: 10.5 }} className="dim" title={x.reason ?? ''}>{x.result === 'refused' ? <>risk check: {riskWhy(x.reason ?? '')}</> : shortWhy(x.reason ?? '')}</td>
                  <td className="r nowrap">{since_(x)}</td>
                </tr>))}</tbody>
            </table>
          ) : (
            <div className="dim" style={{ padding: '10px 12px', fontSize: 11.5, lineHeight: 1.5 }}>
              <b style={{ color: '#fff' }}>No setups yet today.</b> The bot checked all {d.coins} coins at every hourly close and none met the rules of {ids}.{' '}
              {buying && shorting ? 'They wait for strong upside breaks to buy and for failed ones to short' : shorting ? 'They wait for failed upside breaks to short' : 'They only buy strong upside breaks'}, so on quiet days there may be none. Nothing is wrong when this is empty; the chart shows how uneven it is.
            </div>
          )}
        </div>
        <div style={{ borderLeft: '1px solid var(--line, #1c232c)', padding: '6px 10px', minWidth: 0 }}>
          <div className="k-lbl" title={`the live strategies' own code replayed on every coin's hourly bars, on the same trailing window the live bot uses${d.recent?.skipped?.length ? `; not replayed (not hourly): ${d.recent.skipped.join(', ')}` : ''}`}>Setups per day · last 30 days</div>
          <div style={{ display: 'flex', alignItems: 'flex-end', gap: 2, height: 58, marginTop: 6 }}>
            {days.map((x, i) => (
              <div key={x.d} title={`${x.d}: ${x.n} setup${x.n === 1 ? '' : 's'}${i === days.length - 1 ? ' (today so far)' : ''}`}
                style={{ flex: 1, minWidth: 2, height: `${x.n ? Math.max(6, (x.n / max) * 100) : 2}%`, background: i === days.length - 1 ? '#8fc3ff' : x.n ? '#3a8dff' : '#26303b', borderRadius: 1 }} />))}
          </div>
          <div className="dim2" style={{ display: 'flex', justifyContent: 'space-between', fontSize: 9.5, marginTop: 2 }}><span>{days[0]?.d.slice(5)}</span><span>today</span></div>
          <div style={{ fontSize: 11, marginTop: 6, lineHeight: 1.6 }}>
            <span><b style={{ color: '#fff' }}>{(d.recent?.perDay ?? 0).toFixed(1)}</b> <span className="dim">a day on average (30 days)</span></span><br />
            <span><b style={{ color: '#fff' }}>{week}</b> <span className="dim">in the last 7 full days</span></span>
            {d.longRun ? <><br /><span title="trades a day in the year-long test, over all coins"><b style={{ color: '#fff' }}>{d.longRun.perDay.toFixed(1)}</b> <span className="dim">a day in the year-long test</span></span></> : null}
          </div>
        </div>
      </div>
    </div>
  );
}

/** The pause's scorecard: the setups it held back, followed as if taken, next to the trades the bot took on the same days. */
function GateRecord({ g }: { g: any }) {
  const demo = useDemo();
  if (!g?.held?.signals) return null;
  const h = g.held, t = g.taken;
  // about-dollars to the nearest $10 (usd() would round anything over $1K to whole thousands)
  const inUsd = (r: number) => {
    if (!g.riskPct || !g.equity) return null;
    const x = Math.round((r * g.riskPct * g.equity) / 10) * 10;
    return `${x < 0 ? '-' : ''}$${Math.abs(x).toLocaleString('en-US')}`;
  };
  const held$ = inUsd(h.sumR);
  const day = new Date(g.since).toLocaleDateString([], { month: 'short', day: 'numeric' });
  const verdict = h.closed < 10 ? 'Too few have closed to judge it yet.'
    : h.sumR < 0 ? 'So far the pause has kept the bot out of losing trades.'
    : demo ? 'So far the setups it held back made more than they lost.'
    : 'So far the pause has cost money: the setups it held back made more than they lost.';
  const tip = 'Both sides are followed the same way, with simulated fills and fees as for a real trade, so they compare fairly. '
    + (demo ? 'Let through means setups the pause allowed that passed scoring. This demo sends no orders. '
      : 'Let through means setups the pause allowed and the bot sent an order for; their results can differ a little from the TRADES page. ')
    + `The bot holds one position per coin, so a held-back setup on a coin it was already in is left out${h.overlap ? ` (${h.overlap} so far)` : ''}. `
    + `1R is the distance from entry to stop.${g.riskPct ? ` Dollars use today's bet size: ${pct(g.riskPct, 2, false)} of the account risked per trade.` : ''}`;
  return (
    <div title={tip} style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '3px 16px', padding: '6px 12px', fontSize: 11.5, lineHeight: 1.5, borderBottom: '1px solid var(--line, #1c232c)' }}>
      <span className="dim">Pause record since {day}</span>
      <span><b style={{ color: '#fff' }}>{h.closed}</b> <span className="dim">held back and finished:</span> <b className={cls(h.sumR)}>{R_(h.sumR)}</b>
        {held$ ? <span className="dim2"> (about {held$})</span> : null}<span className="dim2">, {h.wins} won</span></span>
      <span><b style={{ color: '#fff' }}>{t.closed}</b> <span className="dim">let through and finished:</span> <b className={cls(t.sumR)}>{R_(t.sumR)}</b></span>
      {h.open ? <span className="dim2">{h.open} held back still open{h.openR != null ? `, ${R_(h.openR)} right now` : ''}</span> : null}
      <span className="dim">{verdict}</span>
    </div>
  );
}

/** The market breadth gate: the live strategies only buy while enough coins are above their 50-day average, and only short while too few are. */
function MarketGate({ m, shorting, demo }: { m: any; shorting: boolean; demo: boolean }) {
  if (!m) return null;
  const tip = `${m.reason}. The live strategies buy breakouts, and over two years of tests they lost money when most coins were below their 50-day average, so new buys wait until at least ${pct(m.needs, 0, false)} are above it.${shorting ? ' Shorts are the other way round: they lost money in healthy markets, so new ones only open while fewer than that are above it.' : ''} Measured at every hourly close.${m.up?.length ? ` ${m.asOf != null ? 'Above at the last reading' : 'Above now'}: ${m.up.join(', ')}.` : ''}`;
  const box = { marginLeft: 10, display: 'inline-flex', alignItems: 'center', gap: 6, fontSize: 10.5, whiteSpace: 'nowrap', flex: 'none' } as const;
  if (m.above50 == null) return <span className="dim2" style={box} title={tip}>market filter: no data</span>;
  // when paused, the note under the header says why; when buying, the reading fits beside the badge
  return (
    <span style={box} title={tip}>
      <Badge s={m.open ? 'ok' : 'blocked'}>{demo ? (m.open ? 'BUY SETUPS ON' : 'BUY SETUPS PAUSED') : m.open ? 'BUYING' : 'BUYS PAUSED'}</Badge>
      {m.open ? <span className="dim2">{pct(m.above50, 0, false)} above 50d{m.asOf != null ? ' · last reading' : ''}{shorting && !m.shorts ? ' · shorts paused' : ''}</span> : null}
    </span>
  );
}

const SEEN_KEY = 'axon.bot.lastSeen';
function AwayReport() {
  const [since, setSince] = useState<number>(() => {
    const last = Number(localStorage.getItem(SEEN_KEY));
    return last && last < Date.now() - 10 * 60_000 ? last : Date.now() - 8 * 3600_000;
  });
  const [mode, setMode] = useState<'visit' | '8h' | '24h'>(() => (Number(localStorage.getItem(SEEN_KEY)) < Date.now() - 10 * 60_000 && Number(localStorage.getItem(SEEN_KEY)) ? 'visit' : '8h'));
  useEffect(() => { // remember when you were last here, so the next visit reports from that moment
    const mark = () => localStorage.setItem(SEEN_KEY, String(Date.now()));
    const t = setInterval(mark, 60_000);
    window.addEventListener('beforeunload', mark);
    return () => { clearInterval(t); window.removeEventListener('beforeunload', mark); mark(); };
  }, []);
  const { data: r } = usePoll<any>(`/bot/since?ts=${Math.floor(since)}`, 30_000);
  const pick = (m: '8h' | '24h') => { setMode(m); setSince(Date.now() - (m === '8h' ? 8 : 24) * 3600_000); };
  const chg = r?.change ?? null;
  const chgPct = r?.equityThen ? chg / r.equityThen : null;
  return (
    <div className="panel away" style={{ flex: 'none' }}>
      <div className="ph"><span className="ttl">While you were away · since {dUtc(since).slice(5)}Z ({dur(Date.now() - since)})</span>
        <div className="sp">
          <span className={`seg-b ${mode === 'visit' ? 'on' : ''}`} style={{ opacity: mode === 'visit' ? 1 : 0.5 }}>last visit</span>
          <span className={`seg-b ${mode === '8h' ? 'on' : ''}`} onClick={() => pick('8h')}>8h</span>
          <span className={`seg-b ${mode === '24h' ? 'on' : ''}`} onClick={() => pick('24h')}>24h</span>
        </div></div>
      {!r ? <div className="dim2" style={{ padding: 10 }}>loading…</div> : (
        <div className="away-grid">
          <div><div className="k-lbl">Account</div><div className={`big-num ${cls(chg)}`} style={{ fontSize: 20 }}>{chg != null ? usd(chg) : '—'}</div><div className="dim2">{chgPct != null ? pct(chgPct) : 'no snapshot yet'}</div></div>
          <div><div className="k-lbl">Trades</div><div className="big-num" style={{ fontSize: 20 }}>{r.trades.opened}</div><div className="dim2">opened{r.trades.shorts ? ` · ${r.trades.shorts} short` : ''} · {r.open} open now</div></div>
          <div><div className="k-lbl">Closed</div><div className="big-num" style={{ fontSize: 20 }}><span className="up">{r.trades.wins}W</span> <span className="dn">{r.trades.losses}L</span></div><div className={cls(r.trades.pnl)}>{usd(r.trades.pnl)} realized</div></div>
          <div><div className="k-lbl">Signals</div><div className="big-num" style={{ fontSize: 20 }}>{r.signals}</div><div className="dim2">{r.candidates?.ordered ?? 0} passed every check</div></div>
          <div style={{ minWidth: 0 }}><div className="k-lbl">Why it didn&apos;t trade more</div>
            <div className="away-why">{r.notTraded.length ? r.notTraded.slice(0, 5).map((w: any) => <span key={w.reason}><b>{w.n}</b> {w.reason}</span>) : <span className="dim2">nothing was turned down</span>}</div></div>
          {r.trades.list.length > 0 && <div className="away-list">{r.trades.list.map((t: any) => (
            <span key={t.id} className="away-trade" onClick={() => goto('TRADES')} title={`${t.strategy} · ${String(t.reason).replace(/_/g, ' ')}`}>
              <span className={`b ${legs(t.side).inCls}`}>{legs(t.side).in}</span> <b className="amb">{t.asset}</b> <b className={cls(t.pnl)}>{usd(t.pnl)}</b></span>))}</div>}
        </div>)}
    </div>
  );
}
