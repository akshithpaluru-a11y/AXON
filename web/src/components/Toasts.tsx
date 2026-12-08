// Live trade pop-ups: when the paper bot buys or sells, a card slides in (with an optional chime), on every page.
// Driven only by real position events from the server; nothing is shown unless a fill happened.
import { useEffect, useState } from 'react';
import { socket } from '../lib/ws';
import { goto, select } from '../lib/store';
import { px, pct, usd, qty } from '../lib/fmt';

export const soundOn = () => localStorage.getItem('axon.sound') === '1';
let ctx: AudioContext | null = null;
/** Short two-note chime: rising for a buy or a winning sell, falling for a losing sell. */
export function chime(kind: 'buy' | 'win' | 'loss') {
  if (!soundOn()) return;
  try {
    ctx ??= new AudioContext();
    const notes = kind === 'loss' ? [660, 440] : kind === 'win' ? [660, 990] : [523, 784];
    notes.forEach((f, i) => {
      const o = ctx!.createOscillator(), g = ctx!.createGain(), t = ctx!.currentTime + i * 0.13;
      o.type = 'triangle'; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(0.18, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.22);
      o.connect(g).connect(ctx!.destination); o.start(t); o.stop(t + 0.25);
    });
  } catch { /* audio not available */ }
}

export function MiniFace({ mood, size = 30 }: { mood: 'up' | 'down' | 'flat'; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="-17 -15 34 32" style={{ flex: 'none' }}>
      <circle cx={0} cy={2} r={14} fill="#e8834d" />
      {mood === 'up' ? <g><rect x={-10} y={-2} width={8} height={4.5} rx={1.4} fill="#000" /><rect x={2} y={-2} width={8} height={4.5} rx={1.4} fill="#000" /></g>
        : <g><ellipse cx={-5} cy={1} rx={1.8} ry={2.2} fill="#1a1a1a" /><ellipse cx={5} cy={1} rx={1.8} ry={2.2} fill="#1a1a1a" /></g>}
      {mood === 'up' && <path d="M-5,8 Q0,12 5,8" stroke="#1a1a1a" strokeWidth={1.6} fill="none" strokeLinecap="round" />}
      {mood === 'flat' && <path d="M-4,9 L4,9" stroke="#1a1a1a" strokeWidth={1.6} strokeLinecap="round" />}
      {mood === 'down' && <><path d="M-5,10 Q0,6.5 5,10" stroke="#1a1a1a" strokeWidth={1.6} fill="none" strokeLinecap="round" /><path d="M11,-6 q2,4 0,6 q-2,-2 0,-6z" fill="#7cc7ff" /></>}
      <path d="M-14,1 A14,14 0 0 1 14,1" stroke="#222" strokeWidth={2.4} fill="none" />
    </svg>
  );
}

interface Toast { key: string; kind: 'buy' | 'win' | 'loss'; title: string; detail: string; instrument: string; at: number }

export function Toasts() {
  const [list, setList] = useState<Toast[]>([]);
  useEffect(() => {
    const seen = new Set<string>();
    const off = socket.on('position', (p: any) => {
      if (!p?.id) return;
      const key = `${p.id}:${p.status}`;
      if (seen.has(key)) return;
      seen.add(key);
      let t: Toast | null = null;
      const strat = String(p.strategy ?? '').split('@')[0].replace(/_/g, ' ');
      const sh = p.side === 'short';
      if (p.status === 'open') t = { key, kind: 'buy', instrument: p.instrument, at: Date.now(), title: `${sh ? 'SHORTED' : 'BOUGHT'} ${p.asset}`, detail: `${qty(p.qty)} @ ${px(p.entry_price)} · ${strat} · stop ${px(p.stop)} · target ${px(p.take_profit)}` };
      else if (p.status === 'closed') {
        const r = p.exit_price && p.entry_price ? (sh ? (p.entry_price - p.exit_price) / p.entry_price : p.exit_price / p.entry_price - 1) : null;
        const win = (p.realized_pnl ?? r ?? 0) >= 0;
        t = { key, kind: win ? 'win' : 'loss', instrument: p.instrument, at: Date.now(), title: `${sh ? 'COVERED' : 'SOLD'} ${p.asset} ${p.realized_pnl != null ? usd(p.realized_pnl) : ''}`,
          detail: `@ ${px(p.exit_price)}${r != null ? ` (${pct(r)} before fees)` : ''} · ${String(p.exit_reason ?? '').replace(/_/g, ' ')} · ${strat}` };
      }
      if (!t) return;
      chime(t.kind);
      setList((l) => [...l.slice(-3), t!]);
      setTimeout(() => setList((l) => l.filter((x) => x.key !== key)), 9000);
    });
    return off;
  }, []);
  if (!list.length) return null;
  return (
    <div className="toasts">
      {list.map((t) => (
        <div key={t.key} className={`toast ${t.kind}`} onClick={() => { localStorage.setItem('axon.tvis.id', t.instrument); select(t.instrument); goto('TRADES'); }}>
          <MiniFace mood={t.kind === 'loss' ? 'down' : 'up'} />
          <div style={{ minWidth: 0 }}>
            <div className="toast-t">{t.title}</div>
            <div className="toast-d">{t.detail}</div>
            <div className="toast-k">paper trade · click to see it on the chart</div>
          </div>
        </div>
      ))}
    </div>
  );
}
