// Top bar: scrolling ticker tape (every asset + global metrics, hover pauses, click charts), paper return, feeds, AI, UTC.
import { useEffect, useState } from 'react';
import { useStore, usePoll, select, goto } from '../lib/store';

const EMPTY: any[] = [];
import { px, pct, usd, cls, num, ok, ago, stopNow } from '../lib/fmt';
import { MiniFace, soundOn, chime } from './Toasts';
import { AxonMark } from './Brand';

function Tape() {
  const assets = useStore((s) => s.instruments?.assets) ?? EMPTY;
  const tickers = useStore((s) => s.tickers);
  const m = useStore((s) => s.market);
  const g = m?.global, agg = m?.aggregates, sent = m?.sentiment;
  const items: React.ReactNode[] = assets.map((a: any) => {
    const id = `coinbase:${a.id}-USD`, t = tickers[id];
    const ch = t?.last && t.open24h ? t.last / t.open24h - 1 : null;
    const stale = t && Date.now() - t.ts > 15_000;
    return (
      <div key={a.id} className="tape-item" onClick={() => { select(id); goto('CHART'); }} title={`${a.name} · ${t?.source ?? 'no data'}${stale ? ' · STALE' : ''} · click to chart`}>
        <span className="s">{a.id}</span><span className={`p ${stale ? 'warn' : ''}`}>{px(t?.last)}</span>
        <span className={`${cls(ch)} ${ch == null ? '' : ch >= 0 ? 'arrow-up' : 'arrow-dn'}`}>{pct(ch)}</span>
      </div>
    );
  });
  const metric = (k: string, v: React.ReactNode, title?: string) => <div key={k} className="tape-item" title={title}><span className="k">{k}</span><span className="p">{v}</span></div>;
  items.splice(3, 0,
    metric('MCAP', <>{usd(g?.totalMcapUsd)} <span className={cls(g?.mcapChange24h)}>{ok(g?.mcapChange24h) ? pct(g.mcapChange24h / 100) : ''}</span></>, g?.source ?? 'CoinGecko unavailable'),
    metric('BTC.D', `${num(g?.btcDominance, 1)}%`, 'BTC dominance (CoinGecko)'));
  items.splice(8, 0,
    metric('F&G', <span className={sent ? (sent.value < 30 ? 'dn' : sent.value > 70 ? 'up' : '') : ''}>{sent ? `${sent.value} ${sent.label}` : '—'}</span>, sent?.source ?? 'unavailable'),
    metric('24H VOL', usd(g?.totalVolUsd), 'Total crypto volume (CoinGecko)'));
  items.splice(13, 0,
    metric('FUNDING', <span className={cls(agg?.avgFundingAnn)}>{ok(agg?.avgFundingAnn) ? pct(agg.avgFundingAnn, 1) : '—'}</span>, 'Mean annualized funding across Kraken Futures perpetuals'),
    metric('BTC RV', ok(agg?.btcRv24h) ? pct(agg.btcRv24h, 0, false) : '—', 'BTC 24h realized volatility, annualized'),
    metric('BREADTH', agg ? `${agg.breadthUp24h}/${agg.n} up` : '—', 'Tracked assets up over 24h'),
    metric('LIQ 15M', usd(agg?.liq15mUsd, 1), 'Kraken Futures liquidation prints, last 15 minutes'));
  return <div className="tape"><div className="tape-track">{items}{items.map((x: any, i) => <span key={`d${i}`} style={{ display: 'contents' }}>{x}</span>)}</div></div>;
}

export function TopBar() {
  const health = useStore((s) => s.health);
  const ws = useStore((s) => s.wsConnected);
  const killed = useStore((s) => s.killed);
  const eq = useStore((s) => s.equity);
  const sys = usePoll<any>('/system', 30_000).data;
  const llm = sys?.llm;
  const [now, setNow] = useState(Date.now());
  useEffect(() => { const t = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(t); }, []);
  const live = health.filter((h: any) => h.status === 'live').length;
  const bad = health.filter((h: any) => ['stale', 'offline'].includes(h.status));
  const start = sys?.paper?.startingCash ?? 100_000;
  const ret = eq ? eq.equity / start - 1 : null;
  return (
    <div className="topbar">
      <div className="logo"><AxonMark />AXON<span className="ver">PAPER</span>{sys?.demo && <span className="ver" style={{ color: 'var(--cyan)', borderColor: 'var(--cyan)', marginLeft: 4 }} title="Public read-only demo: live prices and signals, no trades. Buttons and settings are switched off here; run AXON on your own computer to use them.">DEMO · READ-ONLY</span>}</div>
      <Tape />
      <div className="tb-right">
        {killed && <div className="tb-item" style={{ background: 'var(--crit)', color: '#000', fontWeight: 800 }}>KILL SWITCH</div>}
        <BotPulse />
        <div className="tb-item" style={{ cursor: 'pointer' }} onClick={() => goto('BOT')} title="Paper account return since start · click for bot performance"><span className="b paper">PAPER</span><span className={cls(ret)} style={{ fontWeight: 800 }}>{pct(ret)}</span></div>
        <PowerItem p={sys?.power} />
        <DiskItem d={sys?.disk} />
        <div className="tb-item" title={health.map((h: any) => `${h.source}: ${h.status}`).join('\n')}><span className={`dot ${ws ? (bad.length ? 'stale' : 'live') : 'offline'}`} /> FEEDS {live}/{health.length}</div>
        <div className="tb-item" title={llm ? (llm.status === 'ready' ? `LLM brief synthesis: ${llm.model}. Agents remain deterministic.` : llm.reason) : 'unknown'}><span className="k">AI</span><span className={llm?.status === 'ready' ? 'up' : 'dim'}>{llm?.status === 'ready' ? 'LLM+DET' : 'DET'}</span></div>
        <div className="tb-item tb-clock" title={new Date(now).toString()}>{new Date(now).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })}<small>LOCAL</small></div>
        <div className="tb-item tb-clock" style={{ color: 'var(--tx2)' }}>{new Date(now).toISOString().slice(11, 16)}<small>UTC</small></div>
      </div>
    </div>
  );
}


/** Shown only while the Mac runs on battery: AXON stops when the battery runs out (it did on Dec 19). */
function PowerItem({ p }: { p: any }) {
  if (!p || p.source !== 'battery' || p.pct == null) return null;
  const low = p.pct <= (p.lowPct ?? 20);
  const left = p.remainingMin ? `about ${Math.floor(p.remainingMin / 60)}h ${p.remainingMin % 60}m left` : 'still estimating the time left';
  return (
    <div className="tb-item" style={low ? { color: 'var(--crit)', fontWeight: 800 } : undefined}
      title={`The Mac is running on battery: ${p.pct}%, ${left}. AXON stops when the battery runs out, as it did on Dec 19 and Dec 22. Plug in the charger to keep the bot running.`}>
      <span className="k">BATTERY</span><span className={low ? '' : 'dim'}>{p.pct}%</span>
    </div>
  );
}

/** Shown only once the Mac's disk is nearly full: a full disk crashed AXON on Dec 15. */
function DiskItem({ d }: { d: any }) {
  if (!d || !(d.freeGB < d.lowGB)) return null;
  return (
    <div className="tb-item" style={{ color: d.freeGB < d.critGB ? 'var(--crit)' : 'var(--dn)', fontWeight: 800 }}
      title={`Only ${d.freeGB.toFixed(1)} GB free on this Mac's disk. AXON crashes when it fills up, as it did on Dec 15. Free some space to keep the bot running.`}>
      <span className="k">DISK</span><span>{d.freeGB.toFixed(1)} GB</span>
    </div>
  );
}

/** Bot heartbeat: is the bot actually checking bars right now, how many strategies are live, open position. Click → TRADES. */
function BotPulse() {
  const tick = useStore((x) => x.ordersTick);
  const { data: a } = usePoll<any>('/bot/activity?limit=1', 15_000, [tick]);
  // open paper position, marked live off the ticker (bid for a long, ask for a short)
  const { data: pos } = usePoll<any>('/paper/positions?limit=1', 15_000, [tick]);
  const op = pos?.open?.[0];
  const tk = useStore((x) => (op ? x.tickers[op.instrument] : null));
  const mark = op ? (op.side === 'short' ? tk?.ask : tk?.bid) ?? op.mark : null;
  const ur = op && mark && op.entry_price ? (op.side === 'short' ? (op.entry_price - mark) / op.entry_price : mark / op.entry_price - 1) : null;
  const [snd, setSnd] = useState(soundOn());
  const fresh = !!a?.lastEval && Date.now() - a.lastEval < 10 * 60_000;
  const live = a?.strategiesLive?.length ?? 0;
  const toggle = (e: React.MouseEvent) => { e.stopPropagation(); const on = !snd; localStorage.setItem('axon.sound', on ? '1' : '0'); setSnd(on); if (on) chime('buy'); };
  return (
    <div className="tb-item bot-pulse" onClick={() => goto('TRADES')}
      title={a ? `Bot: ${live} live strateg${live === 1 ? 'y' : 'ies'} · ${a.barsEvaluated} closed bars checked since start${a.lastEval ? ` · last check ${ago(a.lastEval)} ago (${a.lastEvalAsset})` : ''} · click for Bot Trades Visual` : 'bot status'}>
      <MiniFace mood={ur != null ? (ur > 0 ? 'up' : ur < 0 ? 'down' : 'flat') : fresh ? 'up' : 'flat'} size={18} />
      <span className="k">BOT</span>
      <span className={`dot ${fresh ? 'live' : 'stale'}`} />
      <span className={fresh ? 'up' : 'dim'}>{a ? (fresh ? `${live} live · ${ago(a.lastEval)}` : live ? `${live} live · waiting for a bar` : 'no live strategies') : '…'}</span>
      {op && <span className={`bot-pos ${cls(ur)}`} title={`open ${op.side} ${op.asset}: entry ${op.entry_price}, stop ${px(stopNow(op))}, target ${op.take_profit} (before fees)`}>{op.side === 'short' ? 'SHORT' : 'LONG'} {op.asset} {ur != null ? pct(ur) : ''}{(pos?.open?.length ?? 0) > 1 ? ` +${pos.open.length - 1}` : ''}</span>}
      <span className="bot-snd" onClick={toggle} title={snd ? 'trade sounds on (click to mute)' : 'trade sounds off (click to turn on)'}><svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round"><path d="M2.5 6h2.5l3.5-3v10l-3.5-3H2.5z" fill="currentColor" fillOpacity=".25" />{snd ? <><path d="M11 5.5a3.5 3.5 0 0 1 0 5" /><path d="M12.8 3.8a6 6 0 0 1 0 8.4" /></> : <path d="M11 6l4 4M15 6l-4 4" />}</svg></span>
    </div>
  );
}
