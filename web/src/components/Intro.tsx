// Opening sequence. A motion intro that greets the operator by name while the server's real readiness checks finish,
// then dissolves into the terminal on its own. Every number shown is live (feeds, coins, strategies, paper equity,
// boot checks); nothing is staged. Any key or click skips it.
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useStore } from '../lib/store';
import { api } from '../lib/api';
import { AxonMark, NAV_GROUPS } from './Brand';

const DESK_NAME: Record<string, string> = { MKTS: 'Markets', SGNL: 'Signals', TRADE: 'Trading', INTEL: 'Intelligence' };

const OWNER = 'Akshith';
const SAVED_NAME = () => localStorage.getItem('axon.name') || '';
const MIN_MS = 5600; // the sequence always plays this long before it may hand over

function greeting(d = new Date()) {
  const h = d.getHours();
  if (h < 5) return 'Late session';
  if (h < 12) return 'Good morning';
  if (h < 17) return 'Good afternoon';
  return 'Good evening';
}

/** Letters resolve out of random glyphs, left to right. */
function Scramble({ text, start, dur = 900, className }: { text: string; start: number; dur?: number; className?: string }) {
  const [out, setOut] = useState('');
  useEffect(() => {
    const G = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789#%&$+=/<>';
    let raf = 0; const t0 = performance.now() + start;
    const step = (now: number) => {
      const p = Math.max(0, Math.min(1, (now - t0) / dur));
      const fixed = Math.floor(p * text.length);
      setOut(now < t0 ? '' : text.split('').map((c, i) => (i < fixed || c === ' ' ? c : G[(Math.random() * G.length) | 0])).join(''));
      if (p < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [text, start, dur]);
  return <span className={className}>{out}</span>;
}

/** Background: signal pulses travelling along curved fibres toward a node, over a faint perspective grid. */
function SignalField() {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const cv = ref.current!; const ctx = cv.getContext('2d')!;
    let w = 0, h = 0, raf = 0;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const resize = () => { w = cv.clientWidth; h = cv.clientHeight; cv.width = w * dpr; cv.height = h * dpr; ctx.setTransform(dpr, 0, 0, dpr, 0, 0); };
    resize(); window.addEventListener('resize', resize);
    // fibres: cubic curves from the edges into a focal point left of centre
    const N = 46;
    const fibres = Array.from({ length: N }, (_, i) => {
      const a = (i / N) * Math.PI * 2 + Math.random() * 0.2;
      return { a, r: 0.75 + Math.random() * 0.5, bend: (Math.random() - 0.5) * 0.9, speed: 0.00006 + Math.random() * 0.00012, phase: Math.random(), hue: Math.random() < 0.16 ? 'b' : 'o' };
    });
    const t0 = performance.now();
    const draw = (now: number) => {
      const t = now - t0;
      ctx.clearRect(0, 0, w, h);
      const fx = w * 0.5, fy = h * 0.46;
      // perspective floor grid
      ctx.save();
      ctx.globalAlpha = Math.min(1, t / 1800) * 0.5;
      ctx.strokeStyle = 'rgba(120,140,170,0.07)'; ctx.lineWidth = 1;
      const hor = h * 0.62;
      for (let i = -24; i <= 24; i++) { ctx.beginPath(); ctx.moveTo(fx + i * 18, hor); ctx.lineTo(fx + i * 160, h + 40); ctx.stroke(); }
      for (let j = 0; j < 14; j++) { const y = hor + Math.pow(j / 14, 2.1) * (h - hor + 40); ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(w, y); ctx.stroke(); }
      ctx.restore();
      // fibres + pulses
      const reveal = Math.min(1, t / 1400);
      for (const f of fibres) {
        const R = Math.max(w, h) * f.r;
        const sx = fx + Math.cos(f.a) * R, sy = fy + Math.sin(f.a) * R * 0.62;
        const c1x = fx + Math.cos(f.a + f.bend) * R * 0.55, c1y = fy + Math.sin(f.a + f.bend) * R * 0.34;
        const c2x = fx + Math.cos(f.a - f.bend) * R * 0.18, c2y = fy + Math.sin(f.a - f.bend) * R * 0.1;
        ctx.beginPath(); ctx.moveTo(sx, sy); ctx.bezierCurveTo(c1x, c1y, c2x, c2y, fx, fy);
        ctx.strokeStyle = f.hue === 'b' ? `rgba(58,141,255,${0.10 * reveal})` : `rgba(255,143,31,${0.085 * reveal})`; ctx.lineWidth = 1; ctx.stroke();
        // a signal travelling inward: a short comet (bright head, fading tail) that dims near the text block
        const bez = (q: number): [number, number] => { const u = 1 - q; return [u * u * u * sx + 3 * u * u * q * c1x + 3 * u * q * q * c2x + q * q * q * fx, u * u * u * sy + 3 * u * u * q * c1y + 3 * u * q * q * c2y + q * q * q * fy]; };
        const p = (f.phase + t * f.speed) % 1;
        const [px, py] = bez(p);
        const dx = (px - fx) / (w * 0.26), dy = (py - fy) / (h * 0.24);
        const mask = Math.max(0.08, Math.min(1, (Math.sqrt(dx * dx + dy * dy) - 0.55) / 0.7));
        const a0 = reveal * Math.min(1, p * 4) * mask;
        const col = f.hue === 'b' ? '90,160,255' : '255,160,70';
        let [lx, ly] = [px, py];
        for (let k = 1; k <= 7; k++) {
          const [qx, qy] = bez(Math.max(0, p - k * 0.012));
          ctx.beginPath(); ctx.moveTo(lx, ly); ctx.lineTo(qx, qy);
          ctx.strokeStyle = `rgba(${col},${a0 * 0.75 * (1 - k / 8)})`; ctx.lineWidth = 1.6 - k * 0.15; ctx.stroke();
          [lx, ly] = [qx, qy];
        }
        const g = ctx.createRadialGradient(px, py, 0, px, py, 6);
        g.addColorStop(0, `rgba(255,255,255,${0.9 * a0})`); g.addColorStop(0.25, `rgba(${col},${0.8 * a0})`); g.addColorStop(1, `rgba(${col},0)`);
        ctx.fillStyle = g; ctx.beginPath(); ctx.arc(px, py, 6, 0, Math.PI * 2); ctx.fill();
      }
      // node glow
      const pulse = 0.6 + 0.4 * Math.sin(t / 420);
      const ng = ctx.createRadialGradient(fx, fy, 0, fx, fy, 160);
      ng.addColorStop(0, `rgba(255,143,31,${0.10 * reveal * pulse})`); ng.addColorStop(1, 'rgba(255,143,31,0)');
      ctx.fillStyle = ng; ctx.beginPath(); ctx.arc(fx, fy, 160, 0, Math.PI * 2); ctx.fill();
      raf = requestAnimationFrame(draw);
    };
    raf = requestAnimationFrame(draw);
    return () => { cancelAnimationFrame(raf); window.removeEventListener('resize', resize); };
  }, []);
  return <canvas ref={ref} className="intro-field" />;
}

function awayLine(a: any) {
  const h = (a.now - a.since) / 3600_000;
  const span = h >= 1 ? `${Math.floor(h)}h ${Math.round((h % 1) * 60)}m` : `${Math.round(h * 60)}m`;
  const t = a.trades ?? {};
  const n = (t.opened ?? 0) + (t.closed ?? 0);
  if (!n) return `While you were away (${span}): no trades. ${a.signals ?? 0} signals checked, none passed every risk check.`;
  const pnl = t.pnl ?? 0;
  const money = `${pnl >= 0 ? '+' : '-'}$${Math.abs(pnl).toFixed(2)}`;
  return `While you were away (${span}): ${t.opened ?? 0} opened, ${t.closed ?? 0} closed (${t.wins ?? 0}W ${t.losses ?? 0}L), ${money} realized · ${a.signals ?? 0} signals checked.`;
}

export function Intro({ onLeave, onDone }: { onLeave?: () => void; onDone: () => void }) {
  const boot = useStore((s) => s.boot);
  const ws = useStore((s) => s.wsConnected);
  const health = useStore((s) => s.health);
  const assets = useStore((s) => s.instruments?.assets);
  const tickers = useStore((s) => s.tickers);
  const [bot, setBot] = useState<any>(null);
  const [alp, setAlp] = useState<any>(null);
  const [t, setT] = useState(0);
  const [leaving, setLeaving] = useState(false);
  const t0 = useRef(performance.now());
  // The public read-only demo greets visitors generically instead of by the owner's name.
  const [name, setName] = useState(SAVED_NAME);
  const [demo, setDemo] = useState(false);
  const now = useMemo(() => new Date(), []);
  useEffect(() => {
    const own = () => setName((n) => n || OWNER);
    api<any>('/system').then((s) => { if (s?.demo) { setDemo(true); setName('to AXON'); } else own(); }).catch(own);
  }, []);

  useEffect(() => { let raf = 0; const f = () => { setT(performance.now() - t0.current); raf = requestAnimationFrame(f); }; raf = requestAnimationFrame(f); return () => cancelAnimationFrame(raf); }, []);
  useEffect(() => { api<any>('/bot/summary').then(setBot).catch(() => {}); api<any>('/broker/alpaca').then(setAlp).catch(() => {}); }, [boot?.ready]);
  // what the bot did since you last had BOT open (only if that was over 30 minutes ago)
  const [away, setAway] = useState<any>(null);
  useEffect(() => {
    const last = Number(localStorage.getItem('axon.bot.lastSeen'));
    if (!last || Date.now() - last < 30 * 60_000) return;
    api<any>(`/bot/since?ts=${Math.floor(last)}`).then(setAway).catch(() => {});
  }, [boot?.ready]);

  const checks = boot?.checks ?? [];
  const done = checks.filter((c) => !['pending', 'running'].includes(c.status)).length;
  const prog = checks.length ? done / checks.length : 0;
  const hardFail = checks.some((c) => c.status === 'fail' && ['db', 'coinbase', 'bars'].includes(c.id));
  const ready = !!boot?.ready || hardFail;
  const gone = useRef(false);
  const leave = useCallback(() => { if (gone.current) return; gone.current = true; setLeaving(true); onLeave?.(); setTimeout(onDone, 950); }, [onDone, onLeave]);
  useEffect(() => { if (t > MIN_MS && ready) leave(); }, [t, ready, leave]);
  useEffect(() => {
    const k = () => leave();
    window.addEventListener('keydown', k); window.addEventListener('pointerdown', k);
    return () => { window.removeEventListener('keydown', k); window.removeEventListener('pointerdown', k); };
  }, [leave]);

  const live = health.filter((h: any) => h.status === 'live').length;
  const strategiesLive = (bot?.strategies ?? []).filter((s: any) => s.stage === 'paper').length;
  const shorts = (bot?.strategies ?? []).filter((s: any) => s.stage === 'paper' && /short|breakdown/.test(s.id)).length;
  const at = (ms: number) => (t >= ms ? 'in' : '');
  const fmtUsd = (v: number) => `$${v.toLocaleString(undefined, { maximumFractionDigits: 0 })}`;
  const manifest: { k: string; v: string; s?: string; tone?: string }[] = [
    { k: 'MARKET DATA', v: assets ? `${assets.length} coins` : '…', s: health.length ? `${live}/${health.length} feeds live · Coinbase · Kraken · Binance.US` : 'connecting to venues' },
    { k: 'STRATEGIES', v: bot ? `${strategiesLive} live` : '…', s: bot ? `${strategiesLive - shorts} long · ${shorts} short · ${demo ? 'signals only' : 're-scored after every trade'}` : '' },
    { k: 'RISK GATE', v: bot?.policy ? `policy v${bot.policy.version}` : '…', s: bot?.policy ? `${(bot.policy.riskPerTradePct * 100).toFixed(1)}% risk per trade${demo ? '' : ' · every order checked'}` : '' },
    { k: 'PAPER ACCOUNT', v: bot ? fmtUsd(bot.equity) : '…', s: bot ? `${bot.ret >= 0 ? '+' : ''}${(bot.ret * 100).toFixed(2)}% since start · no real money`  : '', tone: bot ? (bot.ret >= 0 ? 'up' : 'dn') : '' },
    { k: 'ALPACA MIRROR', v: alp ? (alp.connected ? 'connected' : alp.state) : '…', s: alp?.connected ? 'paper account · second fill on every long' : alp?.reason || '' },
  ];
  const tape = (assets ?? []).slice(0, 12).map((a: any) => {
    const tk = tickers[`coinbase:${a.id}-USD`]; const ch = tk?.last && tk.open24h ? tk.last / tk.open24h - 1 : null;
    return { id: a.id, p: tk?.last, ch };
  });

  return (
    <div className={`intro ${leaving ? 'leaving' : ''}`}>
      <SignalField />
      <div className="intro-vignette" />
      <div className="intro-top">
        <span className={`intro-fade ${at(300)}`}><AxonMark size={14} /> AXON TERMINAL</span>
        <span className={`intro-fade ${at(500)}`}>{now.toLocaleDateString(undefined, { weekday: 'long', month: 'long', day: 'numeric' })} · {new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false })}</span>
      </div>

      <div className="intro-center">
        <div className={`intro-mark ${at(200)}`}><AxonMark size={64} glow className="intro-svg" /></div>
        <div className="intro-word"><Scramble text="AXON" start={500} dur={800} /></div>
        <div className={`intro-rule ${at(1100)}`} />
        <div className="intro-hello">
          <div className={`intro-greet ${at(1500)}`}>{greeting(now)},</div>
          <div className="intro-name">
            <span className={`w ${at(1800)}`}>Welcome</span>{' '}
            <span className={`w name ${at(2050)}`}>{name}</span>
          </div>
          <div className={`intro-sub ${at(2500)}`}>{demo ? 'Read-only demo: prices and signals are live. It places no trades, and buttons are off.' : away ? awayLine(away) : 'Your desk is live. Markets, strategies and the paper book are loading below.'}</div>
        </div>
      </div>

      <div className={`intro-manifest ${at(2700)}`}>
        {manifest.map((m, i) => (
          <div key={m.k} className={`im-row ${at(2800 + i * 180)}`}>
            <div className="im-k">{m.k}</div>
            <div className={`im-v ${m.tone ?? ''}`}>{m.v}</div>
            <div className="im-s">{m.s}</div>
          </div>
        ))}
      </div>

      <div className={`intro-checks ${at(1200)}`}>
        <div className="ic-h">SYSTEM CHECK <b>{done}/{checks.length || '…'}</b></div>
        {(checks.length ? checks : []).slice(-9).map((c) => (
          <div key={c.id} className={`ic-row ${c.status}`}><i />{c.label}<span>{c.status === 'running' || c.status === 'pending' ? '' : c.ms != null ? `${c.ms}ms` : ''}</span></div>
        ))}
        {!ws && !boot && <div className="ic-row warn"><i />connecting to the AXON server…</div>}
      </div>

      <div className={`intro-desks ${at(2900)}`}>
        <div className="idk-h">{NAV_GROUPS.reduce((n, g) => n + g.codes.length, 0)} FUNCTIONS · 4 DESKS</div>
        {NAV_GROUPS.filter((g) => g.k !== 'SYS').map((g, gi) => (
          <div key={g.k} className="idk" style={{ ['--gc' as any]: g.color }}>
            <div className="idk-k">{DESK_NAME[g.k] ?? g.k}</div>
            <div className="idk-codes">{g.codes.map((c, ci) => <span key={c} className={at(3050 + gi * 260 + ci * 60)}>{c}</span>)}</div>
          </div>
        ))}
      </div>

      <div className={`intro-tape ${at(3200)}`}>
        <div className="it-run">{[...tape, ...tape].map((x: any, i: number) => <span key={i}><b>{x.id}</b> {x.p != null ? x.p.toLocaleString(undefined, { maximumFractionDigits: x.p < 1 ? 4 : 2 }) : '—'} <em className={x.ch == null ? '' : x.ch >= 0 ? 'up' : 'dn'}>{x.ch == null ? '' : `${x.ch >= 0 ? '+' : ''}${(x.ch * 100).toFixed(2)}%`}</em></span>)}</div>
      </div>

      <div className="intro-bottom">
        <div className="ib-bar"><i style={{ width: `${Math.max(prog, Math.min(1, t / MIN_MS) * 0.3) * 100}%` }} /></div>
        <div className="ib-txt">
          <span>{ready ? (hardFail ? 'Starting with degraded data. Details stay visible in SYS.' : 'All systems ready') : `Initializing · ${done}/${checks.length || '…'} checks`}</span>
          <span className="dim2">press any key to skip</span>
        </div>
      </div>
    </div>
  );
}
