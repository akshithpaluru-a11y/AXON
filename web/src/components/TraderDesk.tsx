// "Mini Claude" at the trading desk: a robot trader at a three-screen desk that reads out what the bot is really doing.
// Every screen and every line it says comes from real data: the account equity curve, the selected coin's closed bars
// (with the live position's entry, stop and target when it holds that coin) and recorded events from /bot/activity.
// The character is decoration: it does not decide anything; the rule-based strategies and the risk gate do.
import { useEffect, useMemo, useState } from 'react';
import { usePoll, useStore } from '../lib/store';
import { socket } from '../lib/ws';
import { ago, pct, usd, px, stopNow } from '../lib/fmt';

type Mood = 'up' | 'down' | 'flat' | 'hype';
/** A real fill the desk is reacting to (from the server's position events), shown for a few seconds. */
type Reaction = { kind: 'open' | 'win' | 'loss'; asset: string; side: 'long' | 'short'; pnl?: number | null; at: number };
const C = { up: '#19d68e', dn: '#ff4d61', blue: '#3a8dff', brand: '#ff8f1f', tx2: '#8e9aa9', tx3: '#566272', warn: '#c2b2ff' };
const TONE: Record<string, string> = { dim: C.tx2, warn: C.warn, info: C.blue, up: C.up, dn: C.dn };

/** Deterministic skyline so the background never jumps between renders. */
const SKY = (() => {
  let s = 7; const r = () => ((s = (s * 9301 + 49297) % 233280) / 233280);
  const out: { x: number; w: number; h: number; lit: [number, number, string][] }[] = [];
  for (let x = -4; x < 244;) {
    const w = 9 + r() * 16, h = 18 + r() * 44, lit: [number, number, string][] = [];
    for (let yy = 4; yy < h - 3; yy += 4) for (let xx = 2; xx < w - 2; xx += 3.2) if (r() < 0.16) lit.push([xx, yy, r() < 0.8 ? '#ffb25e' : '#6fa8ff']);
    out.push({ x, w, h, lit }); x += w + 1 + r() * 3;
  }
  return out;
})();

/** Path helpers for a series drawn into a box. */
function series(pts: number[], x: number, y: number, w: number, h: number, extra: number[] = []) {
  if (pts.length < 2) return { line: '', area: '', yOf: (_: number) => y + h / 2, last: [x + w, y + h / 2] as [number, number] };
  const all = [...pts, ...extra.filter(Number.isFinite)];
  const lo = Math.min(...all), hi = Math.max(...all), r = hi - lo || 1;
  const yOf = (v: number) => y + h - ((v - lo) / r) * h;
  const xy = pts.map((v, i) => [x + (i / (pts.length - 1)) * w, yOf(v)] as [number, number]);
  const line = xy.map(([a, b], i) => `${i ? 'L' : 'M'}${a.toFixed(1)},${b.toFixed(1)}`).join(' ');
  return { line, area: `${line} L${x + w},${y + h} L${x},${y + h} Z`, yOf, last: xy[xy.length - 1] };
}

function Monitor({ x, y, w, h, label, right, children, glow }: { x: number; y: number; w: number; h: number; label: string; right?: string; children?: React.ReactNode; glow: string }) {
  return (
    <g>
      <rect x={x - 6} y={y - 4} width={w + 12} height={h + 10} rx={6} fill={glow} opacity={0.08} filter="url(#tdblur)" />
      <line x1={x + w / 2} y1={y + h + 2} x2={x + w / 2} y2={96} stroke="#1a222c" strokeWidth={2.2} />
      <rect x={x - 1.5} y={y - 1.5} width={w + 3} height={h + 3} rx={2.5} fill="#0b1016" stroke="#232c38" strokeWidth={0.8} />
      <rect x={x} y={y} width={w} height={h} rx={1.2} fill="#03060a" />
      <rect x={x} y={y} width={w} height={6.5} fill="#ffffff" opacity={0.03} />
      <text x={x + 2.5} y={y + 4.7} fontSize={3.9} fill={C.tx2} fontFamily="ui-monospace, monospace" fontWeight={700} letterSpacing={0.3}>{label}</text>
      {right && <text x={x + w - 2.5} y={y + 4.7} fontSize={3.9} fill="#fff" fontFamily="ui-monospace, monospace" fontWeight={700} textAnchor="end">{right}</text>}
      {children}
      <rect x={x} y={y} width={w} height={h} rx={1.2} fill="url(#tdgloss)" />
    </g>
  );
}

function Bot({ mood, busy, talking }: { mood: Mood; busy: boolean; talking: boolean }) {
  const eye = mood === 'up' || mood === 'hype' ? C.up : mood === 'down' ? C.dn : '#bfe3ff';
  return (
    <g transform="translate(120,0)">
      {/* chair */}
      <rect x={-24} y={62} width={48} height={46} rx={10} fill="#0d1218" stroke="#1d2631" strokeWidth={0.8} />
      <path d="M-18,66 h36" stroke={C.brand} strokeOpacity={0.55} strokeWidth={0.8} strokeLinecap="round" />
      {/* torso */}
      <path d="M-19,106 C-20,86 -15,78 0,77 C15,78 20,86 19,106 Z" fill="url(#tdsuit)" stroke="#2a3442" strokeWidth={0.6} />
      <path d="M-5,77.5 L0,86 L5,77.5" fill="none" stroke="#3a4656" strokeWidth={0.9} />
      <path d="M8.5,88 l2.2,-4.2 l2.2,4.2" fill="none" stroke={C.brand} strokeWidth={1} strokeLinecap="round" strokeLinejoin="round" />
      <circle cx={10.7} cy={83.6} r={0.8} fill={C.brand} />
      {/* arms to the keyboard */}
      <path className={busy ? 'td-arm-l' : ''} d="M-17,84 C-22,92 -18,99 -9,100" fill="none" stroke="#1b232d" strokeWidth={6} strokeLinecap="round" />
      <path className={busy ? 'td-arm-r' : ''} d="M17,84 C22,92 18,99 9,100" fill="none" stroke="#1b232d" strokeWidth={6} strokeLinecap="round" />
      {/* neck */}
      <rect x={-4} y={71} width={8} height={7} rx={2} fill="#2a3340" />
      {/* head */}
      <g className={`td-head ${mood === 'down' ? 'sad' : ''}`}>
        <line x1={0} y1={46} x2={0} y2={38} stroke="#9aa6b4" strokeWidth={1} />
        <circle cx={0} cy={37} r={2.4} fill={C.brand} className="td-node" />
        <rect x={-17} y={45} width={34} height={28} rx={11} fill="url(#tdshell)" />
        <ellipse cx={-7} cy={49.5} rx={8} ry={2.4} fill="#fff" opacity={0.55} />
        {/* visor */}
        <rect x={-13} y={53} width={26} height={13} rx={6} fill="url(#tdvisor)" stroke="#000" strokeWidth={0.6} />
        <g filter="url(#tdglow)" stroke={eye} fill={eye} strokeLinecap="round" strokeWidth={1.7}>
          {mood === 'up' && <><path d="M-8.5,61 q2.5,-4 5,0" fill="none" /><path d="M3.5,61 q2.5,-4 5,0" fill="none" /></>}
          {mood === 'flat' && <g className="td-blink"><rect x={-8.5} y={57} width={5} height={4.6} rx={1.6} stroke="none" /><rect x={3.5} y={57} width={5} height={4.6} rx={1.6} stroke="none" /></g>}
          {mood === 'hype' && <><path d="M-6,56.4 l.9,2.3 2.3,.9 -2.3,.9 -.9,2.3 -.9,-2.3 -2.3,-.9 2.3,-.9z" stroke="none" /><path d="M6,56.4 l.9,2.3 2.3,.9 -2.3,.9 -.9,2.3 -.9,-2.3 -2.3,-.9 2.3,-.9z" stroke="none" /></>}
          {mood === 'down' && <><path d="M-8.5,58.2 l5,2.2" /><path d="M8.5,58.2 l-5,2.2" /><path d="M-6.5,62.5 h1.4 M5.1,62.5 h1.4" strokeWidth={1.2} /></>}
        </g>
        {busy && <rect className="td-scan" x={-13} y={53} width={3} height={13} fill="#fff" opacity={0.12} />}
        {/* headset */}
        <path d="M-17.5,56 C-17.5,40 17.5,40 17.5,56" stroke="#0e141b" strokeWidth={2.6} fill="none" />
        <rect x={-20} y={53} width={5} height={10} rx={2.2} fill="#121921" stroke="#2a3442" strokeWidth={0.6} />
        <rect x={15} y={53} width={5} height={10} rx={2.2} fill="#121921" stroke="#2a3442" strokeWidth={0.6} />
        <path d="M-18,62 C-17,70 -12,71 -7,69.5" stroke="#121921" strokeWidth={1.3} fill="none" />
        <circle cx={-7} cy={69.5} r={1.3} fill={talking ? C.brand : '#3a4452'} className={talking ? 'td-mic' : ''} />
      </g>
    </g>
  );
}

export function TraderDesk({ spark, summary, coin }: { spark?: number[]; summary?: any; coin?: string }) {
  const tick = useStore((s) => s.ordersTick);
  const { data: act } = usePoll<any>('/bot/activity?limit=40', 5000, [tick]);
  const events: any[] = act?.events ?? [];
  const [i, setI] = useState(0);
  const [react, setReact] = useState<Reaction | null>(null);
  useEffect(() => socket.on('position', (p: any) => {
    if (!p?.id || !['open', 'closed'].includes(p.status)) return;
    const side = p.side === 'short' ? 'short' : 'long';
    const kind = p.status === 'open' ? 'open' : (p.realized_pnl ?? 0) >= 0 ? 'win' : 'loss';
    setReact({ kind, asset: p.asset, side, pnl: p.realized_pnl, at: Date.now() });
  }), []);
  useEffect(() => { if (!react) return; const t = setTimeout(() => setReact(null), 9000); return () => clearTimeout(t); }, [react]);
  const [typed, setTyped] = useState('');
  const open = summary?.open?.[0];
  const upnl = (summary?.open ?? []).reduce((a: number, p: any) => a + (p.upnl ?? 0), 0);
  const baseMood: Mood = open ? (upnl > 0 ? 'up' : upnl < 0 ? 'down' : 'flat') : (summary?.ret ?? 0) > 0 ? 'up' : 'flat';
  const mood: Mood = react ? (react.kind === 'loss' ? 'down' : 'hype') : baseMood;
  const rCol = react ? (react.kind === 'loss' ? C.dn : react.kind === 'win' ? C.up : react.side === 'short' ? C.dn : C.up) : '';
  const rText = react ? (react.kind === 'open' ? `${react.side === 'short' ? 'SHORT' : 'LONG'} ${react.asset}` : `${react.side === 'short' ? 'COVER' : 'SELL'} ${react.asset}`) : '';
  const rSub = react ? (react.kind === 'open' ? 'NEW PAPER POSITION' : react.pnl != null ? usd(react.pnl) : 'CLOSED') : '';
  const status = open
    ? `${open.side === 'short' ? 'Short' : 'Holding'} ${open.asset} ${pct(open.uret)} (${usd(open.upnl)}). Stop ${px(stopNow(open))}, target ${px(open.take_profit)}.`
    : `No position. Watching ${act?.watching ?? '…'} coins with ${act?.strategiesLive?.length ?? '…'} live strateg${act?.strategiesLive?.length === 1 ? 'y' : 'ies'}.`;
  const lines = useMemo(() => [{ ts: Date.now(), tone: open ? (upnl >= 0 ? 'up' : 'dn') : 'dim', text: status, kind: 'status' }, ...events.slice(0, 6)], [events, status, open, upnl]);
  const cur = lines[i % lines.length];

  useEffect(() => { const t = setInterval(() => setI((x) => x + 1), 5200); return () => clearInterval(t); }, []);
  useEffect(() => {
    if (!cur) return;
    let k = 0; setTyped('');
    const t = setInterval(() => { k += 2; setTyped(cur.text.slice(0, k)); if (k >= cur.text.length) clearInterval(t); }, 18);
    return () => clearInterval(t);
  }, [cur?.text]); // eslint-disable-line react-hooks/exhaustive-deps

  // "busy" = the strategies checked a closed bar or a signal recently (bars close every 5 minutes)
  const lastWork = Math.max(act?.lastScan ?? 0, act?.lastEval ?? 0);
  const busy = lastWork > 0 && Date.now() - lastWork < 12 * 60_000;
  const talking = typed.length < (cur?.text?.length ?? 0);

  // left screen: account equity (last ~day of snapshots)
  const eqPts: number[] = useMemo(() => (summary?.equityCurve ?? []).slice(-240).map((p: any) => p.equity), [summary?.equityCurve]);
  const eq = series(eqPts, 9, 20, 56, 23);
  const eqCol = (summary?.ret ?? 0) >= 0 ? C.up : C.dn;
  // centre screen: the selected coin's closed bars, with the live position's levels if it holds this coin
  const sp = spark ?? [];
  const held = open && coin && open.asset === coin ? open : null;
  const lv = held ? [held.entry_price, stopNow(held), held.take_profit] : [];
  const pr = series(sp, 84, 13, 72, 28, lv);
  const prCol = sp.length > 1 && sp[sp.length - 1] >= sp[0] ? C.up : C.dn;
  const chg = sp.length > 1 ? sp[sp.length - 1] / sp[0] - 1 : null;
  const feed = events.slice(0, 6);

  return (
    <div className={`desk mood-${mood}`}>
      <div className="desk-stage">
        <svg viewBox="0 0 240 138" className="desk-svg">
          <defs>
            <linearGradient id="tdsky" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#050a14" /><stop offset="0.7" stopColor="#03060b" /><stop offset="1" stopColor="#020304" /></linearGradient>
            <linearGradient id="tdgloss" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stopColor="#fff" stopOpacity="0.06" /><stop offset="0.45" stopColor="#fff" stopOpacity="0" /></linearGradient>
            <linearGradient id="tdshell" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#f2f5f8" /><stop offset="1" stopColor="#9ba7b5" /></linearGradient>
            <linearGradient id="tdvisor" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#141b24" /><stop offset="1" stopColor="#020407" /></linearGradient>
            <linearGradient id="tdsuit" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#222b36" /><stop offset="1" stopColor="#0f141a" /></linearGradient>
            <linearGradient id="tdedge" x1="0" y1="0" x2="1" y2="0"><stop offset="0" stopColor={C.blue} stopOpacity="0" /><stop offset="0.3" stopColor={C.blue} stopOpacity="0.7" /><stop offset="0.7" stopColor={C.brand} stopOpacity="0.8" /><stop offset="1" stopColor={C.brand} stopOpacity="0" /></linearGradient>
            <linearGradient id="tdarea" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor={prCol} stopOpacity="0.35" /><stop offset="1" stopColor={prCol} stopOpacity="0" /></linearGradient>
            <linearGradient id="tdeqa" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor={eqCol} stopOpacity="0.3" /><stop offset="1" stopColor={eqCol} stopOpacity="0" /></linearGradient>
            <linearGradient id="tdglass" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#ffffff" stopOpacity="0.035" /><stop offset="0.5" stopColor="#ffffff" stopOpacity="0" /></linearGradient>
            <radialGradient id="tdlamp" cx="0.5" cy="0" r="0.8"><stop offset="0" stopColor={C.brand} stopOpacity="0.18" /><stop offset="1" stopColor={C.brand} stopOpacity="0" /></radialGradient>
            <filter id="tdblur" x="-30%" y="-30%" width="160%" height="160%"><feGaussianBlur stdDeviation="4" /></filter>
            <filter id="tdglow" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="0.9" result="b" /><feMerge><feMergeNode in="b" /><feMergeNode in="SourceGraphic" /></feMerge></filter>
          </defs>
          <rect width={240} height={138} fill="url(#tdsky)" />
          {/* night skyline through the window */}
          <g opacity={0.9}>
            {SKY.map((b, k) => (
              <g key={k} transform={`translate(${b.x},${96 - b.h})`}>
                <rect width={b.w} height={b.h} fill="#070c13" />
                {b.lit.map(([lx, ly, c], j) => <rect key={j} x={lx} y={ly} width={1.2} height={1.6} fill={c} opacity={0.45} className={j % 11 === 0 ? 'td-win' : ''} style={j % 11 === 0 ? { animationDelay: `${(k * 613 + j * 97) % 4000}ms` } : undefined} />)}
              </g>
            ))}
          </g>
          {[60, 120, 180].map((x) => <line key={x} x1={x} y1={0} x2={x} y2={96} stroke="#0d131b" strokeWidth={1.2} />)}
          <rect width={240} height={138} fill="url(#tdlamp)" />

          {/* left: account equity */}
          <Monitor x={8} y={12} w={58} h={36} label="ACCOUNT" right={summary ? pct(summary.ret) : ''} glow={eqCol}>
            {eq.area && <path d={eq.area} fill="url(#tdeqa)" />}
            {eq.line && <path d={eq.line} fill="none" stroke={eqCol} strokeWidth={0.9} />}
            {summary && <text x={10.5} y={46} fontSize={4.2} fill="#fff" fontFamily="ui-monospace, monospace" fontWeight={700}>{usd(summary.equity, 0)}</text>}
          </Monitor>
          {/* centre: the coin on the chart */}
          <Monitor x={82} y={5} w={76} h={40} label={`${coin ?? ''} 5M`} right={chg == null ? '' : `${chg >= 0 ? '+' : ''}${(chg * 100).toFixed(2)}%`} glow={prCol}>
            {pr.area && <path d={pr.area} fill="url(#tdarea)" />}
            {pr.line && <path d={pr.line} fill="none" stroke={prCol} strokeWidth={1} />}
            {held && [[held.take_profit, C.up], [held.entry_price, '#fff'], [stopNow(held), C.dn]].map(([v, c]) => (
              <line key={String(c)} x1={84} x2={156} y1={pr.yOf(v as number)} y2={pr.yOf(v as number)} stroke={c as string} strokeWidth={0.5} strokeDasharray="1.6 1.2" />
            ))}
            {pr.line && <circle cx={pr.last[0]} cy={pr.last[1]} r={1.4} fill={prCol} className="td-live" />}
            {held && <text x={85} y={43.5} fontSize={3.8} fill={held.side === 'short' ? C.dn : C.up} fontFamily="ui-monospace, monospace" fontWeight={700}>{held.side === 'short' ? 'SHORT' : 'LONG'} OPEN</text>}
          </Monitor>
          {/* right: the real event feed */}
          <Monitor x={174} y={12} w={58} h={36} label="EVENTS" right={busy ? 'LIVE' : 'IDLE'} glow={C.blue}>
            {feed.map((e, k) => (
              <text key={`${e.ts}-${k}`} x={176} y={23 + k * 4.4} fontSize={3.2} fill={TONE[e.tone] ?? C.tx2} fontFamily="ui-monospace, monospace" className="td-feed" style={{ animationDelay: `${k * 60}ms` }}>
                {new Date(e.ts).toISOString().slice(11, 16)} {String(e.text).slice(0, 26)}
              </text>
            ))}
          </Monitor>

          <Bot mood={mood} busy={busy} talking={talking} />
          {react && (
            <g key={react.at} className="td-react">
              <rect x={82} y={5} width={76} height={40} rx={1.2} fill="#03060a" opacity={0.86} />
              <rect x={82} y={5} width={76} height={40} rx={1.2} fill="none" stroke={rCol} strokeWidth={1} className="td-flash" />
              <text x={120} y={23} textAnchor="middle" fontSize={8.5} fontWeight={800} fill={rCol} fontFamily="ui-monospace, monospace" letterSpacing={0.6}>{rText}</text>
              <text x={120} y={33} textAnchor="middle" fontSize={5} fontWeight={700} fill="#fff" fontFamily="ui-monospace, monospace" letterSpacing={0.5}>{rSub}</text>
              {react.kind !== 'loss' && Array.from({ length: 14 }, (_, k) => {
                const a = (k / 14) * Math.PI * 2, d = 16 + (k % 3) * 7;
                return <rect key={k} x={119} y={58} width={2} height={2} fill={k % 3 ? rCol : C.brand} className="td-burst" style={{ ['--dx' as any]: `${(Math.cos(a) * d).toFixed(1)}px`, ['--dy' as any]: `${(Math.sin(a) * d * 0.7 - 6).toFixed(1)}px`, animationDelay: `${(k % 4) * 40}ms` }} />;
              })}
            </g>
          )}

          {/* desk */}
          <path d="M-2,100 L242,100 L242,138 L-2,138 Z" fill="#070a0e" />
          <rect x={-2} y={99.2} width={244} height={1.3} fill="url(#tdedge)" />
          <rect x={-2} y={100.5} width={244} height={6} fill="url(#tdedge)" opacity={0.08} />
          <rect x={-2} y={100} width={244} height={38} fill="url(#tdglass)" />
          {/* keyboard */}
          <rect x={101} y={96.5} width={38} height={4.4} rx={1} fill="#0e141b" stroke="#232c38" strokeWidth={0.5} />
          {Array.from({ length: 11 }, (_, k) => <rect key={k} x={103 + k * 3.2} y={97.6} width={2.4} height={1.1} rx={0.3} fill="#2a3442" className={busy ? 'td-key' : ''} style={{ animationDelay: `${(k * 137) % 700}ms` }} />)}
          {Array.from({ length: 9 }, (_, k) => <rect key={`b${k}`} x={104.6 + k * 3.2} y={99.1} width={2.4} height={1.1} rx={0.3} fill="#232c38" />)}
          {/* mug */}
          <rect x={194} y={88} width={11} height={12} rx={2} fill="#121921" stroke="#2a3442" strokeWidth={0.6} />
          <path d="M205,91 q4,0 4,3.5 q0,3.5 -4,3.5" stroke="#2a3442" strokeWidth={1.4} fill="none" />
          <path d="M197.6,96 l1.9,-3.6 l1.9,3.6" fill="none" stroke={C.brand} strokeWidth={0.8} strokeLinecap="round" />
          <path className="td-steam" d="M197.5,85 q-2.5,-3.5 0,-7 q2.5,-3.5 0,-7" stroke="#ffffff40" strokeWidth={1.1} fill="none" />
          <path className="td-steam d2" d="M201.5,85 q-2.5,-3.5 0,-7 q2.5,-3.5 0,-7" stroke="#ffffff30" strokeWidth={1.1} fill="none" />
          {/* name plate */}
          <g transform="translate(10,115)">
            <rect width={74} height={14} rx={2} fill="#0b1016" stroke="#232c38" strokeWidth={0.6} />
            <path d="M5,10 l2.6,-5.2 l2.6,5.2" fill="none" stroke={C.brand} strokeWidth={1} strokeLinecap="round" strokeLinejoin="round" />
            <text x={14} y={9.2} fontSize={5.2} fill="#fff" fontFamily="ui-monospace, monospace" fontWeight={800} letterSpacing={0.8}>MINI CLAUDE</text>
            <circle cx={68} cy={7} r={1.6} fill={busy ? C.up : C.tx3} className={busy ? 'td-live' : ''} />
          </g>
          <text x={230} y={126} fontSize={4} fill={C.tx3} fontFamily="ui-monospace, monospace" textAnchor="end" letterSpacing={0.4}>{busy ? 'SCANNING' : 'IDLE'} · PAPER DESK</text>
        </svg>
        <div className="desk-bubble" style={{ ['--tone' as any]: TONE[cur?.tone] ?? C.tx3 }}>
          <div className="desk-bubble-k"><span>MINI CLAUDE</span><span className="sep">›</span>{cur?.kind === 'status' ? 'right now' : `${cur?.kind ?? ''} · ${ago(cur?.ts)} ago`}</div>
          <div className="desk-bubble-t">{typed}<span className="desk-caret">▍</span></div>
        </div>
      </div>
      <div className="desk-log">
        {events.slice(0, 14).map((e, k) => (
          <div key={k} className="desk-log-row"><span className="dim2">{new Date(e.ts).toISOString().slice(11, 19)}</span><i style={{ background: TONE[e.tone] }} /><span style={{ color: e.tone === 'up' || e.tone === 'dn' ? TONE[e.tone] : e.tone === 'dim' ? C.tx2 : '#c4ccd5' }}>{e.text}</span></div>
        ))}
        {!events.length && <div className="dim2" style={{ padding: 8 }}>No bot activity recorded yet.</div>}
      </div>
      <div className="desk-foot">Mini Claude reads out real bot events. It doesn't pick trades: the rule-based strategies and the risk gate do. {busy ? <span className="up">● checking every closed bar</span> : <span className="dim2">● idle (no bar or signal checks in the last 12 min)</span>}</div>
    </div>
  );
}
