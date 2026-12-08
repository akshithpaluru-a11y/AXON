// Resizable, collapsible panel helpers. Sizes persist in localStorage and in the server workspace.
import { useCallback, useEffect, useRef, useState } from 'react';
import { put } from '../lib/api';

const KEY = 'axon.layout.v2'; // v2: launchpad defaults
export interface LayoutState { left: number; right: number; bottom: number; leftOpen: boolean; rightOpen: boolean; bottomOpen: boolean }
const DEF: LayoutState = { left: 250, right: 320, bottom: 200, leftOpen: true, rightOpen: true, bottomOpen: true };

let saveTimer: ReturnType<typeof setTimeout> | null = null;
export function useLayout() {
  const [l, setL] = useState<LayoutState>(() => ({ ...DEF, ...JSON.parse(localStorage.getItem(KEY) ?? '{}') }));
  const update = useCallback((p: Partial<LayoutState>) => setL((cur) => {
    const n = { ...cur, ...p };
    localStorage.setItem(KEY, JSON.stringify(n));
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => void put('/workspaces/default', { name: 'Default', layout: n }).catch(() => {}), 1500);
    return n;
  }), []);
  return [l, update] as const;
}

/** Drag handle. `axis` x resizes width, y resizes height; `sign` flips direction for right/bottom panels. */
export function Splitter({ axis, value, onChange, sign = 1, min = 120, max = 900 }: { axis: 'x' | 'y'; value: number; onChange: (v: number) => void; sign?: 1 | -1; min?: number; max?: number }) {
  const start = useRef<{ p: number; v: number } | null>(null);
  useEffect(() => {
    const move = (e: MouseEvent) => {
      if (!start.current) return;
      const d = (axis === 'x' ? e.clientX : e.clientY) - start.current.p;
      onChange(Math.max(min, Math.min(max, start.current.v + sign * d)));
    };
    const up = () => { start.current = null; document.body.style.cursor = ''; };
    window.addEventListener('mousemove', move);
    window.addEventListener('mouseup', up);
    return () => { window.removeEventListener('mousemove', move); window.removeEventListener('mouseup', up); };
  }, [axis, onChange, sign, min, max]);
  return <div className={axis === 'x' ? 'split-h' : 'split-v'} onMouseDown={(e) => { start.current = { p: axis === 'x' ? e.clientX : e.clientY, v: value }; document.body.style.cursor = axis === 'x' ? 'col-resize' : 'row-resize'; e.preventDefault(); }} />;
}

export function Panel({ title, right, children, className = '', style }: { title: React.ReactNode; right?: React.ReactNode; children: React.ReactNode; className?: string; style?: React.CSSProperties }) {
  return (
    <div className={`panel ${className}`} style={style}>
      <div className="ph"><span className="ttl">{title}</span><div className="sp">{right}</div></div>
      <div className="pb">{children}</div>
    </div>
  );
}

export function Card({ title, right, children, style, bodyStyle }: { title: React.ReactNode; right?: React.ReactNode; children: React.ReactNode; style?: React.CSSProperties; bodyStyle?: React.CSSProperties }) {
  return (
    <div className="card" style={style}>
      <div className="ph"><span className="ttl">{title}</span><div className="sp">{right}</div></div>
      <div className="pb" style={bodyStyle}>{children}</div>
    </div>
  );
}

export const Badge = ({ s, children }: { s: string; children?: React.ReactNode }) => <span className={`b ${s}`}>{children ?? s}</span>;
/** Order status badge: resting limit orders show as WORKING (blue). */
export const OrderBadge = ({ status }: { status: string }) => <Badge s={status === 'filled' ? 'ok' : status === 'rejected' ? 'rejected' : status === 'working' ? 'running' : 'pending'}>{status}</Badge>;
/** MKT, or LMT with its limit price. */
export const OrderType = ({ o }: { o: { type: string; limit_price?: number | null } }) => <span className={o.type === 'limit' ? 'blue' : 'dim'} title={o.type === 'limit' ? 'Post-only limit order: rests on the book, fills only from real trades, maker fee' : 'Market order: walks the live book, taker fee'}>{o.type === 'limit' ? `LMT ${o.limit_price ?? ''}` : 'MKT'}</span>;
export const KindBadge = ({ k }: { k: string }) => <span className={`b ${k === 'observed' ? 'obs' : k === 'computed' ? 'cmp' : 'inf'}`} title={k === 'observed' ? 'Observed fact reported by a venue/source' : k === 'computed' ? 'Deterministically computed from observed data' : 'Inference — not a fact'}>{k === 'observed' ? 'OBS' : k === 'computed' ? 'CALC' : 'INF'}</span>;
