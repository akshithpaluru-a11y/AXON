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
  // Mini Claude's head: white shell, dark visor, LED eyes coloured by mood, antenna node in the AXON orange
  const eye = mood === 'up' ? '#19d68e' : mood === 'down' ? '#ff4d61' : '#bfe3ff';
  return (
    <svg width={size} height={size} viewBox="-19 -22 38 38" style={{ flex: 'none' }}>
      <defs><linearGradient id="mfshell" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stopColor="#f2f5f8" /><stop offset="1" stopColor="#9ba7b5" /></linearGradient></defs>
      <line x1={0} y1={-9} x2={0} y2={-17} stroke="#9aa6b4" strokeWidth={1.2} />
      <circle cx={0} cy={-18} r={2.6} fill="#ff8f1f" />
      <rect x={-16} y={-10} width={32} height={25} rx={10} fill="url(#mfshell)" />
      <rect x={-12} y={-3} width={24} height={12} rx={5.5} fill="#05080c" />
      <g stroke={eye} fill={eye} strokeLinecap="round" strokeWidth={1.8} style={{ filter: `drop-shadow(0 0 1.5px ${eye})` }}>
        {mood === 'up' && <><path d="M-8,4.5 q2.4,-3.8 4.8,0" fill="none" /><path d="M3.2,4.5 q2.4,-3.8 4.8,0" fill="none" /></>}
        {mood === 'flat' && <><rect x={-8} y={0.5} width={4.6} height={4.2} rx={1.5} stroke="none" /><rect x={3.4} y={0.5} width={4.6} height={4.2} rx={1.5} stroke="none" /></>}
        {mood === 'down' && <><path d="M-8,1.5 l4.6,2" fill="none" /><path d="M8,1.5 l-4.6,2" fill="none" /></>}
      </g>
      <path d="M-16.5,1 C-16.5,-14 16.5,-14 16.5,1" stroke="#0e141b" strokeWidth={2.4} fill="none" />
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
