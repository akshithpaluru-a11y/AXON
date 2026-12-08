// Command line with Bloomberg-style autocomplete: type a page code, a coin, or both ("FLOW ETH").
// Suggestions come from the page registry and the live instrument list; prices are the live Coinbase tickers.
import { useMemo, useRef, useState } from 'react';
import { useStore } from '../lib/store';
import { PAGES, pageByCode } from '../pages/registry';
import { NAV_GROUPS } from './Brand';

type Sugg = { kind: 'page' | 'coin' | 'cmd'; key: string; run: string; code: string; label: string; desc?: string; color?: string; asset?: string };

const groupOf = (code: string) => NAV_GROUPS.find((g) => g.codes.includes(code));
const QUICK = ['BOT', 'TRADES', 'CHART', 'MKT', 'RISK', 'ALPHA'];

function suggest(raw: string, assets: any[]): Sugg[] {
  const v = raw.toUpperCase().replace(/^\s+/, '');
  const page = (p: (typeof PAGES)[number]): Sugg => ({ kind: 'page', key: p.code, run: p.code, code: p.code, label: p.name, desc: p.blocked ? `blocked · ${p.blocked}` : p.desc, color: groupOf(p.code)?.color });
  if (!v) return QUICK.map((c) => PAGES.find((p) => p.code === c)).filter(Boolean).map((p) => page(p!));
  const parts = v.split(/\s+/);
  if (parts.length > 1 && pageByCode.has(parts[0])) {
    const q = parts[1] ?? '';
    return assets.filter((a) => a.id.startsWith(q) || String(a.name ?? '').toUpperCase().startsWith(q))
      .sort((a, b) => Number(b.id === q) - Number(a.id === q))
      .slice(0, 8)
      .map((a) => ({ kind: 'coin', key: `${parts[0]}-${a.id}`, run: `${parts[0]} ${a.id}`, code: a.id, label: a.name ?? a.id, asset: a.id, desc: `open ${parts[0]} on ${a.id}`, color: groupOf(parts[0])?.color }));
  }
  const q = parts[0];
  const pages = PAGES.filter((p) => p.code.startsWith(q) || (q.length >= 2 && p.name.toUpperCase().includes(q)))
    .sort((a, b) => Number(b.code.startsWith(q)) - Number(a.code.startsWith(q)) || Number(b.code === q) - Number(a.code === q))
    .slice(0, 6).map(page);
  const coins = assets.filter((a) => a.id.startsWith(q) || String(a.name ?? '').toUpperCase().startsWith(q))
    .sort((a, b) => Number(b.id === q) - Number(a.id === q))
    .slice(0, 5).map((a): Sugg => ({ kind: 'coin', key: a.id, run: a.id, code: a.id, label: a.name ?? a.id, asset: a.id, desc: 'open on CHART' }));
  const extra: Sugg[] = 'INTRO'.startsWith(q) && q.length >= 2 ? [{ kind: 'cmd', key: 'INTRO', run: 'INTRO', code: 'INTRO', label: 'Replay the opening sequence' }] : [];
  // exact coin match first when the query is a coin, otherwise pages first
  return assets.some((a) => a.id === q) ? [...coins, ...pages, ...extra] : [...pages, ...coins, ...extra];
}

export function CmdBar({ inputRef, run }: { inputRef: React.RefObject<HTMLInputElement | null>; run: (v: string) => void }) {
  const [v, setV] = useState('');
  const [hi, setHi] = useState(0);
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLDivElement>(null);
  const assets = useStore((s) => s.instruments?.assets) ?? [];
  const tickers = useStore((s) => s.tickers);
  const list = useMemo(() => suggest(v, assets), [v, assets]);
  const sel = list[Math.min(hi, list.length - 1)];
  const go = (s: string) => { run(s); setV(''); setHi(0); setOpen(false); inputRef.current?.blur(); };
  const r = wrap.current?.getBoundingClientRect();

  return (
    <div className="cmdwrap" ref={wrap}>
      <span className="pr">›</span>
      <input ref={inputRef} className="cmd" value={v} placeholder="FLOW ETH  ·  press / to type" spellCheck={false}
        onFocus={() => setOpen(true)} onBlur={() => setTimeout(() => setOpen(false), 120)}
        onChange={(e) => { setV(e.target.value); setHi(0); setOpen(true); }}
        onKeyDown={(e) => {
          if (e.key === 'ArrowDown') { e.preventDefault(); setHi((h) => Math.min(list.length - 1, h + 1)); }
          else if (e.key === 'ArrowUp') { e.preventDefault(); setHi((h) => Math.max(0, h - 1)); }
          else if (e.key === 'Tab' && sel) { e.preventDefault(); setV(sel.run + (sel.kind === 'page' ? ' ' : '')); setHi(0); }
          else if (e.key === 'Enter') { e.preventDefault(); go(open && sel && v.trim() ? sel.run : v); }
          else if (e.key === 'Escape') { setV(''); setOpen(false); inputRef.current?.blur(); }
        }} />
      <span className="go" onMouseDown={(e) => { e.preventDefault(); go(sel && v.trim() ? sel.run : v); }} title="run the command (Enter)">GO</span>
      {open && list.length > 0 && r && (
        <div className="cmd-pop" style={{ left: r.left, top: r.bottom + 2 }}>
          <div className="cmd-pop-h"><span>{v.trim() ? 'MATCHES' : 'JUMP TO'}</span><span>↑↓ select · Tab complete · Enter go</span></div>
          {list.map((s, k) => {
            const tk = s.asset ? tickers[`coinbase:${s.asset}-USD`] : null;
            const ch = tk?.last && tk.open24h ? tk.last / tk.open24h - 1 : null;
            return (
              <div key={s.key} className={`cmd-row ${k === hi ? 'on' : ''}`} onMouseEnter={() => setHi(k)} onMouseDown={(e) => { e.preventDefault(); go(s.run); }}>
                <span className={`cmd-code ${s.kind}`} style={{ ['--gc' as any]: s.color ?? '#566272' }}>{s.kind === 'coin' && s.run.includes(' ') ? s.run : s.code}</span>
                <span className="cmd-label">{s.label}</span>
                {tk?.last != null ? (
                  <span className="cmd-px">{tk.last.toLocaleString(undefined, { maximumFractionDigits: tk.last < 1 ? 4 : 2 })} {ch != null && <em className={ch >= 0 ? 'up' : 'dn'}>{ch >= 0 ? '+' : ''}{(ch * 100).toFixed(2)}%</em>}</span>
                ) : <span className="cmd-desc">{s.desc}</span>}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
