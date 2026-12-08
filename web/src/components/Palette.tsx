// Command palette (Ctrl/Cmd+K): pages, instruments and actions. Instrument rows show the live ticker for that venue.
import { useEffect, useMemo, useRef, useState } from 'react';
import { PAGES } from '../pages/registry';
import { getState, goto, select, useStore } from '../lib/store';
import { post } from '../lib/api';
import { NAV_GROUPS } from './Brand';

interface Item { code: string; label: string; desc?: string; kind: 'page' | 'action' | 'spot' | 'perp'; color?: string; inst?: string; danger?: boolean; run: () => void }

const groupColor = (code: string) => NAV_GROUPS.find((g) => g.codes.includes(code))?.color;

export function Palette({ onClose }: { onClose: () => void }) {
  const [q, setQ] = useState('');
  const [i, setI] = useState(0);
  const ref = useRef<HTMLInputElement>(null);
  const list$ = useRef<HTMLDivElement>(null);
  const tickers = useStore((s) => s.tickers);
  useEffect(() => ref.current?.focus(), []);
  const items = useMemo<Item[]>(() => {
    const s = getState();
    const pages: Item[] = PAGES.map((p) => ({ code: p.code, label: p.name, desc: p.blocked ? `blocked · ${p.blocked}` : p.desc, kind: 'page', color: groupColor(p.code), run: () => goto(p.code) }));
    const insts: Item[] = (s.instruments?.instruments ?? []).map((x: any) => ({ code: x.asset, label: x.id, desc: x.type === 'perp' ? 'perpetual future · opens DERIV' : 'spot', kind: x.type === 'perp' ? 'perp' : 'spot', inst: x.id, run: () => { select(x.id); if (x.type === 'perp') goto('DERIV'); } }));
    const actions: Item[] = [
      { code: 'KILL', label: 'Engage kill switch', desc: 'block all new paper orders', kind: 'action', danger: true, run: () => void post('/risk/kill', { on: true }) },
      { code: 'UNKILL', label: 'Release kill switch', desc: 'allow new paper orders again', kind: 'action', run: () => void post('/risk/kill', { on: false }) },
      { code: 'FLAT', label: 'Flatten all paper positions', desc: 'close every open position at market', kind: 'action', danger: true, run: () => { if (confirm('Flatten all paper positions?')) void post('/risk/flatten'); } },
    ];
    return [...pages, ...actions, ...insts];
  }, []);
  const ql = q.trim().toLowerCase();
  const list = (ql ? items.filter((x) => x.code.toLowerCase().startsWith(ql) || x.label.toLowerCase().includes(ql) || (ql.length > 2 && (x.desc ?? '').toLowerCase().includes(ql)))
    .sort((a, b) => Number(b.code.toLowerCase() === ql) - Number(a.code.toLowerCase() === ql) || Number(b.code.toLowerCase().startsWith(ql)) - Number(a.code.toLowerCase().startsWith(ql)))
    : items).slice(0, 60);
  const run = (x?: Item) => { if (x) { x.run(); onClose(); } };
  useEffect(() => { list$.current?.querySelector('.it.on')?.scrollIntoView({ block: 'nearest' }); }, [i]);
  return (
    <div className="overlay" onMouseDown={onClose}>
      <div className="palette" onMouseDown={(e) => e.stopPropagation()}>
        <div className="pal-in"><span className="pr">⌘K</span>
          <input ref={ref} value={q} placeholder="Page, coin or action: CHART, SOL, kill…" spellCheck={false} onChange={(e) => { setQ(e.target.value); setI(0); }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') { setI((x) => Math.min(list.length - 1, x + 1)); e.preventDefault(); }
              else if (e.key === 'ArrowUp') { setI((x) => Math.max(0, x - 1)); e.preventDefault(); }
              else if (e.key === 'Enter') run(list[i]);
              else if (e.key === 'Escape') onClose();
            }} />
        </div>
        <div className="items" ref={list$}>
          {list.map((x, k) => {
            const tk = x.inst ? tickers[x.inst] : null;
            const ch = tk?.last && tk.open24h ? tk.last / tk.open24h - 1 : null;
            return (
              <div key={x.code + x.label} className={`it ${k === i ? 'on' : ''}`} onMouseEnter={() => setI(k)} onClick={() => run(x)}>
                <span className={`cmd-code ${x.danger ? 'danger' : ''}`} style={{ ['--gc' as any]: x.danger ? '#ff4d61' : x.color ?? (x.kind === 'action' ? '#ff8f1f' : '#566272') }}>{x.code}</span>
                <span className="pal-l">{x.label}</span>
                <span className="pal-d">{x.desc}</span>
                {tk?.last != null ? <span className="cmd-px">{tk.last.toLocaleString(undefined, { maximumFractionDigits: tk.last < 1 ? 5 : 2 })}{ch != null && <em className={ch >= 0 ? 'up' : 'dn'}>{ch >= 0 ? '+' : ''}{(ch * 100).toFixed(2)}%</em>}</span>
                  : <span className="pal-kind">{x.kind}</span>}
              </div>
            );
          })}
          {!list.length && <div className="pal-empty">Nothing matches “{q}”.</div>}
        </div>
        <div className="pal-foot"><span>{list.length} result{list.length === 1 ? '' : 's'}</span><span>↑↓ navigate · Enter open · Esc close</span></div>
      </div>
    </div>
  );
}
