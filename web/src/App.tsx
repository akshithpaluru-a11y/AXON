// Terminal shell: top market bar, command/nav bar, resizable watchlist | page | intel, bottom execution panel.
import { lazy, Suspense, useEffect, useRef, useState } from 'react';
import { useStore, goto, select, getState } from './lib/store';
import { PAGES, pageByCode } from './pages/registry';
import { Intro } from './components/Intro';
import { TopBar } from './components/TopBar';
import { Watchlist } from './components/Watchlist';
import { IntelStream } from './components/IntelStream';
import { ExecPanel } from './components/ExecPanel';
import { Palette } from './components/Palette';
import { Splitter, useLayout } from './components/Layout';
import { ago } from './lib/fmt';
import { ErrorBoundary } from './components/ErrorBoundary';
import { Toasts } from './components/Toasts';
import { NAV_GROUPS } from './components/Brand';

const Pages = lazy(() => import('./pages/Pages'));

export default function App() {
  // intro → (crossfade) → terminal. The intro plays once per browser tab; type INTRO in the command line to replay it.
  const [phase, setPhase] = useState<'intro' | 'leaving' | 'done'>(() => (sessionStorage.getItem('axon.entered') === '1' ? 'done' : 'intro'));
  return (
    <>
      {phase !== 'intro' && <Terminal reveal={phase === 'leaving'} />}
      {phase !== 'done' && <Intro onLeave={() => setPhase('leaving')} onDone={() => { sessionStorage.setItem('axon.entered', '1'); setPhase('done'); }} />}
    </>
  );
}

function Terminal({ reveal = false }: { reveal?: boolean }) {
  const [revealed] = useState(reveal);
  const [L, setL] = useLayout();
  const [palette, setPalette] = useState(false);
  const page = useStore((s) => s.page);
  const cmdRef = useRef<HTMLInputElement>(null);
  const [cmd, setCmd] = useState('');

  useEffect(() => {
    const k = (e: KeyboardEvent) => {
      const typing = (e.target as HTMLElement)?.tagName === 'INPUT' || (e.target as HTMLElement)?.tagName === 'TEXTAREA' || (e.target as HTMLElement)?.tagName === 'SELECT';
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') { e.preventDefault(); setPalette((p) => !p); return; }
      if (typing) return;
      if (e.key === '/') { e.preventDefault(); cmdRef.current?.focus(); }
      else if (e.altKey && e.code === 'BracketLeft') setL({ leftOpen: !getStateL().leftOpen });
      else if (e.altKey && e.code === 'BracketRight') setL({ rightOpen: !getStateL().rightOpen });
      else if (e.altKey && e.code === 'Backslash') setL({ bottomOpen: !getStateL().bottomOpen });
      else if (e.altKey && /^Digit[1-9]$/.test(e.code)) goto(PAGES[Number(e.code.slice(5)) - 1].code);
    };
    window.addEventListener('keydown', k);
    return () => window.removeEventListener('keydown', k);
  }, [setL]);
  const lref = useRef(L); lref.current = L;
  const getStateL = () => lref.current;

  function runCmd(raw: string) {
    const v = raw.trim().toUpperCase().replace(/<?GO>?$/, '').trim();
    if (!v) return;
    if (v === 'INTRO') { sessionStorage.removeItem('axon.entered'); location.reload(); return; }
    const [a, b] = v.split(/\s+/);
    if (pageByCode.has(a)) goto(a);
    const asset = pageByCode.has(a) ? b : a;
    if (asset && getState().instruments?.assets.some((x: any) => x.id === asset)) { select(`coinbase:${asset}-USD`); if (!pageByCode.has(a)) goto('CHART'); }
    setCmd('');
  }

  return (
    <div className={`app ${revealed ? 'reveal' : ''}`}>
      <ErrorBoundary label="top bar"><TopBar /></ErrorBoundary>
      <div className="navbar">
        <div className="cmdwrap">
          <span className="pr">›</span>
          <input ref={cmdRef} className="cmd" value={cmd} placeholder="FLOW ETH  ·  press / to type" onChange={(e) => setCmd(e.target.value)} onKeyDown={(e) => { if (e.key === 'Enter') runCmd(cmd); if (e.key === 'Escape') { setCmd(''); cmdRef.current?.blur(); } }} />
          <span className="go" onClick={() => runCmd(cmd)} title="run the command (Enter)">GO</span>
        </div>
        {NAV_GROUPS.map((g) => (
          <div key={g.k} className="grp" style={{ ['--gc' as any]: g.color }}>
            <span className="grp-k">{g.k}</span>
            {g.codes.map((code) => { const i = PAGES.findIndex((x) => x.code === code); const p = PAGES[i]; if (!p) return null;
              return <div key={p.code} className={`tab ${page === p.code ? 'on' : ''} ${p.blocked ? 'blk' : ''}`} title={`${p.name} — ${p.desc}${i < 9 ? ` (Alt+${i + 1})` : ''}${p.blocked ? `\nBLOCKED: ${p.blocked}` : ''}`} onClick={() => goto(p.code)}>{p.code}</div>; })}
          </div>
        ))}
        {PAGES.filter((p) => !NAV_GROUPS.some((g) => g.codes.includes(p.code))).map((p) => <div key={p.code} className={`tab ${page === p.code ? 'on' : ''}`} onClick={() => goto(p.code)}>{p.code}</div>)}
        <div className="tab" style={{ marginLeft: 'auto' }} onClick={() => setPalette(true)} title="Command palette">⌘K</div>
      </div>
      <div className="main">
        {L.leftOpen ? <><div style={{ width: L.left, flex: 'none', display: 'flex' }}><ErrorBoundary label="watchlist"><Watchlist /></ErrorBoundary></div><Splitter axis="x" value={L.left} onChange={(v) => setL({ left: v })} min={200} max={520} /></>
          : <div className="collapsed-rail" onClick={() => setL({ leftOpen: true })}>WATCHLIST ›</div>}
        <div className="center">
          <div key={page} className="grow page-in" style={{ minHeight: 0, display: 'flex', flexDirection: 'column' }}>
            <ErrorBoundary key={page} label={page}><Suspense fallback={<div className="empty">loading…</div>}><Pages code={page} /></Suspense></ErrorBoundary>
          </div>
          {L.bottomOpen ? <><Splitter axis="y" value={L.bottom} onChange={(v) => setL({ bottom: v })} sign={-1} min={90} max={600} /><div style={{ height: L.bottom, flex: 'none' }}><ErrorBoundary label="execution"><ExecPanel /></ErrorBoundary></div></>
            : <div className="statusbar" style={{ cursor: 'pointer', borderTop: '1px solid var(--line)' }} onClick={() => setL({ bottomOpen: true })}>▲ EXECUTION PANEL (Alt+\)</div>}
        </div>
        {L.rightOpen ? <><Splitter axis="x" value={L.right} onChange={(v) => setL({ right: v })} sign={-1} min={240} max={640} /><div style={{ width: L.right, flex: 'none', display: 'flex' }}><ErrorBoundary label="intel"><IntelStream /></ErrorBoundary></div></>
          : <div className="collapsed-rail" style={{ borderLeft: '1px solid var(--line)' }} onClick={() => setL({ rightOpen: true })}>‹ INTELLIGENCE</div>}
      </div>
      <StatusBar />
      {palette && <Palette onClose={() => setPalette(false)} />}
      <Toasts />
    </div>
  );
}

function StatusBar() {
  const health = useStore((s) => s.health);
  const ws = useStore((s) => s.wsConnected);
  const jobs = useStore((s) => s.jobs);
  const sel = useStore((s) => s.selected);
  return (
    <div className="statusbar">
      <span><span className={`dot ${ws ? 'live' : 'offline'}`} /> {ws ? 'CONNECTED' : 'DISCONNECTED — reconnecting'}</span>
      {health.map((h: any) => <span key={h.source} title={`${h.note ?? ''}\nlag p50 ${h.lagP50 ?? '—'}ms p95 ${h.lagP95 ?? '—'}ms · ${h.msgPerSec} msg/s · reconnects ${h.reconnects}${h.lastError ? `\nlast error: ${h.lastError}` : ''}`}><span className={`dot ${h.status}`} /> {h.source}{h.lagP50 != null ? ` ${h.lagP50}ms` : ''}</span>)}
      <span style={{ marginLeft: 'auto' }}>SEL {sel}</span>
      <span>last agent job {jobs[0] ? `${jobs[0].agent} ${ago(jobs[0].ts)} ago` : '—'}</span>
      <span>⌘K palette · / command · Alt+[ ] \ panels · Alt+1–9 pages</span>
    </div>
  );
}
