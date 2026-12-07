// Command palette (Ctrl/Cmd+K): pages, instruments and actions.
import { useEffect, useMemo, useRef, useState } from 'react';
import { PAGES } from '../pages/registry';
import { getState, goto, select } from '../lib/store';
import { post } from '../lib/api';

interface Item { code: string; label: string; run: () => void }

export function Palette({ onClose }: { onClose: () => void }) {
  const [q, setQ] = useState('');
  const [i, setI] = useState(0);
  const ref = useRef<HTMLInputElement>(null);
  useEffect(() => ref.current?.focus(), []);
  const items = useMemo<Item[]>(() => {
    const s = getState();
    const pages = PAGES.map((p) => ({ code: p.code, label: `${p.name} — ${p.desc}${p.blocked ? ' (blocked)' : ''}`, run: () => goto(p.code) }));
    const insts = (s.instruments?.instruments ?? []).map((x: any) => ({ code: x.asset, label: `${x.id} · ${x.type}`, run: () => { select(x.id); if (x.type === 'perp') goto('DERIV'); } }));
    const actions: Item[] = [
      { code: 'KILL', label: 'Engage kill switch (block all new paper orders)', run: () => void post('/risk/kill', { on: true }) },
      { code: 'UNKILL', label: 'Release kill switch', run: () => void post('/risk/kill', { on: false }) },
      { code: 'FLAT', label: 'Flatten all paper positions now', run: () => { if (confirm('Flatten all paper positions?')) void post('/risk/flatten'); } },
    ];
    return [...pages, ...actions, ...insts];
  }, []);
  const ql = q.trim().toLowerCase();
  const list = (ql ? items.filter((x) => x.code.toLowerCase().startsWith(ql) || x.label.toLowerCase().includes(ql)) : items).slice(0, 60);
  const run = (x?: Item) => { if (x) { x.run(); onClose(); } };
  return (
    <div className="overlay" onMouseDown={onClose}>
      <div className="palette" onMouseDown={(e) => e.stopPropagation()}>
        <input ref={ref} value={q} placeholder="Type a page code (CHART, FLOW, RISK…), asset or action" onChange={(e) => { setQ(e.target.value); setI(0); }}
          onKeyDown={(e) => {
            if (e.key === 'ArrowDown') { setI((x) => Math.min(list.length - 1, x + 1)); e.preventDefault(); }
            else if (e.key === 'ArrowUp') { setI((x) => Math.max(0, x - 1)); e.preventDefault(); }
            else if (e.key === 'Enter') run(list[i]);
            else if (e.key === 'Escape') onClose();
          }} />
        <div className="items">
          {list.map((x, k) => <div key={x.code + x.label} className={`it ${k === i ? 'on' : ''}`} onMouseEnter={() => setI(k)} onClick={() => run(x)}><span className="code">{x.code}</span><span className="d">{x.label}</span></div>)}
        </div>
      </div>
    </div>
  );
}
