// "Mini Claude" at the trading desk: an animated character that reads out what the bot is really doing.
// Every line it says is a recorded event from /bot/activity (signals scored, risk decisions, fills, reviews).
// The character is decoration: it does not decide anything; the rule-based strategies and the risk gate do.
import { useEffect, useMemo, useState } from 'react';
import { usePoll, useStore } from '../lib/store';
import { ago, pct, usd, px } from '../lib/fmt';

type Mood = 'up' | 'down' | 'flat';
const TONE: Record<string, string> = { dim: '#8f9cab', warn: '#ffd60a', info: '#2f9bff', up: '#13e08a', dn: '#ff3d55' };

function Screen({ x, pts, color }: { x: number; pts: number[]; color: string }) {
  const path = useMemo(() => {
    if (pts.length < 2) return '';
    const lo = Math.min(...pts), hi = Math.max(...pts), r = hi - lo || 1;
    return pts.map((v, i) => `${i ? 'L' : 'M'}${(x + 3 + (i / (pts.length - 1)) * 54).toFixed(1)},${(41 - ((v - lo) / r) * 26).toFixed(1)}`).join(' ');
  }, [pts, x]);
  return (
    <g>
      <rect x={x} y={10} width={60} height={38} rx={2} fill="#05080b" stroke="#2a2a2a" />
      <rect x={x} y={10} width={60} height={38} rx={2} fill={color} opacity={0.05} className="td-glow" />
      <path d={path} fill="none" stroke={color} strokeWidth={1.4} />
      <rect x={x + 27} y={48} width={6} height={6} fill="#1c1c1c" />
    </g>
  );
}

function Character({ mood, busy }: { mood: Mood; busy: boolean }) {
  return (
    <g transform="translate(104,58)">
      {/* chair back */}
      <rect x={-22} y={14} width={44} height={40} rx={8} fill="#141414" stroke="#222" />
      {/* body */}
      <rect x={-17} y={18} width={34} height={30} rx={11} fill="#e07a45" />
      <rect x={-4} y={19} width={8} height={14} fill="#fff" opacity={0.9} />
      <path d="M0,21 l-3,4 l3,9 l3,-9 z" fill="#1e3a8a" />
      {/* arms (typing) */}
      <rect className={busy ? 'td-arm-l' : ''} x={-21} y={28} width={9} height={16} rx={4} fill="#d06c3a" />
      <rect className={busy ? 'td-arm-r' : ''} x={12} y={28} width={9} height={16} rx={4} fill="#d06c3a" />
      {/* head */}
      <g className="td-head">
        <circle cx={0} cy={4} r={15} fill="#e8834d" />
        <ellipse cx={-6} cy={-6} rx={6} ry={3} fill="#f29a66" opacity={0.6} />
        {mood === 'up' ? (
          <g><rect x={-11} y={0} width={9} height={5} rx={1.5} fill="#000" /><rect x={2} y={0} width={9} height={5} rx={1.5} fill="#000" /><rect x={-2} y={1} width={4} height={1.4} fill="#000" /></g>
        ) : (
          <g className="td-blink"><ellipse cx={-5} cy={3} rx={1.8} ry={2.3} fill="#1a1a1a" /><ellipse cx={5} cy={3} rx={1.8} ry={2.3} fill="#1a1a1a" /></g>
        )}
        {mood === 'up' && <path d="M-5,10 Q0,14 5,10" stroke="#1a1a1a" strokeWidth={1.6} fill="none" strokeLinecap="round" />}
        {mood === 'flat' && <path d="M-4,11 L4,11" stroke="#1a1a1a" strokeWidth={1.6} strokeLinecap="round" />}
        {mood === 'down' && <path d="M-5,12 Q0,8.5 5,12" stroke="#1a1a1a" strokeWidth={1.6} fill="none" strokeLinecap="round" />}
        {mood === 'down' && <path className="td-sweat" d="M12,-4 q2,4 0,6 q-2,-2 0,-6z" fill="#7cc7ff" />}
        {/* headset */}
        <path d="M-15,3 A15,15 0 0 1 15,3" stroke="#222" strokeWidth={2.6} fill="none" />
        <rect x={-18} y={0} width={5} height={8} rx={2} fill="#2a2a2a" />
        <rect x={13} y={0} width={5} height={8} rx={2} fill="#2a2a2a" />
        <path d="M-16,8 Q-14,15 -6,14" stroke="#2a2a2a" strokeWidth={1.4} fill="none" />
        <circle cx={-6} cy={14} r={1.6} fill="#ffa21a" />
      </g>
    </g>
  );
}

export function TraderDesk({ spark, summary }: { spark?: number[]; summary?: any }) {
  const tick = useStore((s) => s.ordersTick);
  const { data: act } = usePoll<any>('/bot/activity?limit=40', 5000, [tick]);
  const events: any[] = act?.events ?? [];
  const [i, setI] = useState(0);
  const [typed, setTyped] = useState('');
  const open = summary?.open?.[0];
  const upnl = (summary?.open ?? []).reduce((a: number, p: any) => a + (p.upnl ?? 0), 0);
  const mood: Mood = open ? (upnl > 0 ? 'up' : upnl < 0 ? 'down' : 'flat') : (summary?.ret ?? 0) > 0 ? 'up' : 'flat';
  const status = open
    ? `${open.side === 'short' ? 'Short' : 'Holding'} ${open.asset} ${pct(open.uret)} (${usd(open.upnl)}). Stop ${px(open.stop)}, target ${px(open.take_profit)}.`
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

  const busy = !!act?.lastScan && Date.now() - act.lastScan < 15 * 60_000;
  const sp = spark ?? [];
  const third = Math.max(2, Math.floor(sp.length / 3));
  const col = (a: number[]) => (a.length > 1 && a[a.length - 1] >= a[0] ? '#13e08a' : '#ff3d55');
  return (
    <div className="desk">
      <div className="desk-stage">
        <svg viewBox="0 0 210 122" className="desk-svg">
          <rect x={0} y={0} width={210} height={122} fill="url(#deskbg)" />
          <defs>
            <linearGradient id="deskbg" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#0d0a05" /><stop offset="1" stopColor="#000" /></linearGradient>
          </defs>
          <Screen x={8} pts={sp.slice(0, third + 1)} color={col(sp.slice(0, third + 1))} />
          <Screen x={75} pts={sp.slice(third, 2 * third + 1)} color={col(sp.slice(third, 2 * third + 1))} />
          <Screen x={142} pts={sp.slice(2 * third)} color={col(sp.slice(2 * third))} />
          <Character mood={mood} busy={busy} />
          {/* desk */}
          <rect x={0} y={100} width={210} height={22} fill="#1a1208" stroke="#3a2a10" />
          <rect x={80} y={95} width={48} height={6} rx={1.5} fill="#222" />
          {Array.from({ length: 10 }, (_, k) => <rect key={k} x={83 + k * 4.4} y={96.5} width={3.2} height={1.4} fill="#3a3a3a" className={busy ? 'td-key' : ''} style={{ animationDelay: `${(k * 97) % 600}ms` }} />)}
          {/* coffee */}
          <rect x={168} y={86} width={13} height={14} rx={2} fill="#e8e1d5" />
          <path d="M181,89 q5,0 5,4 q0,4 -5,4" stroke="#e8e1d5" strokeWidth={2} fill="none" />
          <path className="td-steam" d="M172,82 q-3,-4 0,-8 q3,-4 0,-8" stroke="#ffffff55" strokeWidth={1.4} fill="none" />
          <path className="td-steam d2" d="M177,82 q-3,-4 0,-8 q3,-4 0,-8" stroke="#ffffff40" strokeWidth={1.4} fill="none" />
          {/* name plate */}
          <rect x={10} y={104} width={58} height={12} rx={1} fill="#000" stroke="#4a3410" />
          <text x={39} y={112.5} textAnchor="middle" fontSize={6.4} fill="#ffa21a" fontFamily="monospace" fontWeight={700}>MINI CLAUDE</text>
          <circle cx={196} cy={110} r={3} fill={busy ? '#13e08a' : '#5a6777'} className={busy ? 'td-live' : ''} />
        </svg>
        <div className="desk-bubble" style={{ borderColor: TONE[cur?.tone] ?? '#333' }}>
          <div className="desk-bubble-k" style={{ color: TONE[cur?.tone] ?? '#8f9cab' }}>{cur?.kind === 'status' ? 'right now' : `${cur?.kind ?? ''} · ${ago(cur?.ts)} ago`}</div>
          <div className="desk-bubble-t">{typed}<span className="desk-caret">▍</span></div>
        </div>
      </div>
      <div className="desk-log">
        {events.slice(0, 14).map((e, k) => (
          <div key={k} className="desk-log-row"><span className="dim2">{new Date(e.ts).toISOString().slice(11, 19)}</span><i style={{ background: TONE[e.tone] }} /><span style={{ color: e.tone === 'dim' ? '#8f9cab' : TONE[e.tone] }}>{e.text}</span></div>
        ))}
        {!events.length && <div className="dim2" style={{ padding: 8 }}>No bot activity recorded yet.</div>}
      </div>
      <div className="desk-foot">Mini Claude reads out real bot events. It doesn't pick trades: the rule-based strategies and the risk gate do. {busy ? <span className="up">● scanning live</span> : <span className="dim2">● idle (no signal checks in the last 15 min)</span>}</div>
    </div>
  );
}
