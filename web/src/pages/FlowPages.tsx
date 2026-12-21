import { useEffect, useMemo, useRef, useState } from 'react';
import { usePoll, useStore, select } from '../lib/store';
import { socket } from '../lib/ws';
import { px, pct, usd, cls, qty, cq, tUtc, sym, ago, ok } from '../lib/fmt';
import { Card } from '../components/Layout';
import { MiniChart } from '../components/MiniChart';
import { Ladder } from './ChartPage';

const spotOf = (id: string) => (id.startsWith('binanceus') ? id : id);

export function FlowPage() {
  const id = spotOf(useStore((s) => s.selected));
  const [tf, setTf] = useState('1m');
  const fp = usePoll<any>(`/footprint?id=${encodeURIComponent(id)}&tf=${tf}&bars=24`, 3000, [id, tf]).data;
  const cvd = usePoll<any>(`/cvd?id=${encodeURIComponent(id)}&step=10000`, 5000, [id]).data;
  const cvdSeries = useMemo(() => cvd ? [{ name: 'CVD', data: cvd.series.map((x: any) => ({ t: x.t, v: x.cvd })), color: '#34d6e6' }, { name: 'Price', scale: 'left' as const, data: cvd.series.map((x: any) => ({ t: x.t, v: x.p })), color: '#5d6977' }] : [], [cvd]);
  return (
    <div className="grid" style={{ gridTemplateColumns: '1fr 300px', gridTemplateRows: '1fr 220px', height: '100%', padding: 6 }}>
      <Card title={`Footprint ${sym(id)} · ${tf}`} right={<>{['15s', '1m', '5m'].map((t) => <button key={t} className={tf === t ? 'on' : ''} onClick={() => setTf(t)}>{t}</button>)}<span className="dim2">bucket {fp?.tick ?? '—'} · coverage from {tUtc(fp?.coverageFrom)}Z</span></>} bodyStyle={{ padding: 0 }}>
        <Footprint fp={fp} />
      </Card>
      <div style={{ gridRow: 'span 2', minHeight: 0, display: 'flex', flexDirection: 'column' }}><Tape id={id} /></div>
      <Card title="Cumulative volume delta (aggressor-side)" right={<span className="dim2">since {tUtc(cvd?.coverageFrom)}Z · cyan CVD · grey price</span>}>
        {cvd?.series.length ? <MiniChart series={cvdSeries} /> : <div className="empty">No trades recorded yet.</div>}
      </Card>
    </div>
  );
}

function Footprint({ fp }: { fp: any }) {
  if (!fp) return <div className="empty">loading…</div>;
  if (!fp.bars.length) return <div className="empty">{fp.note}</div>;
  const bars = fp.bars.slice(-16);
  const prices = [...new Set<number>(bars.flatMap((b: any) => b.cells.map((c: any) => c.p)))].sort((a, b) => b - a);
  const maxCell = Math.max(...bars.flatMap((b: any) => b.cells.map((c: any) => c.b + c.s)), 1e-12);
  return (
    <div style={{ overflow: 'auto', height: '100%' }}>
      <table className="t" style={{ fontSize: 10, tableLayout: 'fixed' }}>
        <thead><tr><th style={{ width: 90 }}>Price</th>{bars.map((b: any) => <th key={b.t} className="c" style={{ width: 96 }}>{tUtc(b.t)}<br /><span className={cls(b.delta)}>Δ {qty(b.delta)}</span></th>)}</tr></thead>
        <tbody>
          {prices.map((p) => (
            <tr key={p}>
              <td className="dim">{px(p)}</td>
              {bars.map((b: any) => {
                const c = b.cells.find((x: any) => x.p === p);
                if (!c) return <td key={b.t} style={{ background: p <= b.h && p >= Math.floor(b.l / fp.tick) * fp.tick ? '#0a0f14' : undefined }} />;
                const tot = c.b + c.s, d = c.b - c.s;
                const a = 0.12 + 0.75 * (tot / maxCell);
                return (
                  <td key={b.t} className="c" style={{ whiteSpace: 'nowrap', overflow: 'hidden', fontSize: 10, minWidth: 96, background: d >= 0 ? `rgba(31,209,138,${a * 0.6})` : `rgba(255,77,94,${a * 0.6})`, outline: b.poc === p ? '1px solid var(--amber)' : undefined }} title={`sell ${c.s} × buy ${c.b}${c.u ? ` · unknown ${c.u}` : ''}`}>
                    <span className="dn">{cq(c.s)}</span><span className="dim2"> × </span><span className="up">{cq(c.b)}</span>
                  </td>
                );
              })}
            </tr>
          ))}
        </tbody>
      </table>
      <div className="note" style={{ padding: 6 }}>Cells: aggressive sell × aggressive buy volume per price bucket (exchange-reported aggressor side). Amber outline = point of control. {fp.note}</div>
    </div>
  );
}

export function Tape({ id }: { id: string }) {
  const [trades, setTrades] = useState<any[]>([]);
  const [minUsd, setMin] = useState(0);
  useEffect(() => {
    setTrades([]);
    fetch(`/api/trades?id=${encodeURIComponent(id)}&limit=200`).then((r) => r.json()).then((d) => setTrades(d.trades.reverse())).catch(() => {});
    const un = socket.sub('trades', id);
    const off = socket.on('trades', (d) => { if (d.id === id) setTrades((t) => [...d.trades.slice().reverse(), ...t].slice(0, 400)); });
    return () => { un(); off(); };
  }, [id]);
  const shown = trades.filter((t) => t.price * t.size >= minUsd);
  return (
    <Card style={{ flex: 1 }} title={`Time & sales ${sym(id)}`} right={<select value={minUsd} onChange={(e) => setMin(Number(e.target.value))}>{[0, 1000, 10000, 50000, 250000].map((v) => <option key={v} value={v}>≥ {usd(v, 0)}</option>)}</select>} bodyStyle={{ padding: 0 }}>
      <table className="t" style={{ fontSize: 10.5 }}>
        <thead><tr><th>Time</th><th className="r">Price</th><th className="r">Size</th><th className="r">USD</th></tr></thead>
        <tbody>
          {shown.slice(0, 250).map((t) => (
            <tr key={t.id + t.ts} style={{ fontWeight: t.price * t.size > 100_000 ? 700 : 400 }}>
              <td className="dim">{new Date(t.ts).toISOString().slice(11, 23)}</td>
              <td className={`r ${t.side === 'buy' ? 'up' : t.side === 'sell' ? 'dn' : ''}`}>{px(t.price)}</td>
              <td className="r">{qty(t.size)}</td><td className="r dim">{usd(t.price * t.size, 1)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Card>
  );
}

export function LiqPage() {
  const sel = useStore((s) => s.selected);
  const options = ['coinbase:BTC-USD', 'coinbase:ETH-USD', 'coinbase:SOL-USD', 'kraken:BTC/USD'];
  const [id, setId] = useState(options.includes(sel) ? sel : options[0]);
  const [secs, setSecs] = useState(600);
  const hm = usePoll<any>(`/heatmap?id=${encodeURIComponent(id)}&seconds=${secs}`, 2000, [id, secs]).data;
  const liq = usePoll<any>('/liquidations', 5000).data;
  return (
    <div className="grid" style={{ gridTemplateColumns: '1fr 230px', gridTemplateRows: '1fr 200px', height: '100%', padding: 6 }}>
      <Card title={`Liquidity heatmap ${sym(id)}`} right={<>
        <select value={id} onChange={(e) => setId(e.target.value)}>{options.map((o) => <option key={o}>{o}</option>)}</select>
        {[300, 600, 1800].map((s) => <button key={s} className={secs === s ? 'on' : ''} onClick={() => setSecs(s)}>{s / 60}m</button>)}
        <span className="dim2">coverage from {tUtc(hm?.coverageFrom)}Z</span>
      </>} bodyStyle={{ padding: 0, position: 'relative' }}>
        <Heatmap data={hm} />
      </Card>
      <div style={{ gridRow: 'span 2', minHeight: 0 }} className="card"><Ladder id={id} rows={28} /></div>
      <Card title="Liquidations — Kraken Futures (observed prints)" right={<span className="dim2">since server start {tUtc(liq?.since)}Z</span>} bodyStyle={{ padding: 0 }}>
        <table className="t">
          <thead><tr><th>Time</th><th>Contract</th><th>Aggressor</th><th className="r">Price</th><th className="r">Size</th><th className="r">USD</th></tr></thead>
          <tbody>
            {liq?.items.length === 0 && <tr><td colSpan={6} className="dim2">No liquidation prints observed since start. (Binance/Bybit liquidation feeds are geo-blocked here; only Kraken Futures is covered.)</td></tr>}
            {liq?.items.slice(0, 100).map((l: any, i: number) => <tr key={i}><td>{tUtc(l.ts)}</td><td className="amb">{sym(l.instrumentId)}</td><td className={l.side === 'buy' ? 'up' : 'dn'}>{l.side}</td><td className="r">{px(l.price)}</td><td className="r">{qty(l.size)}</td><td className="r">{usd(l.usd)}</td></tr>)}
          </tbody>
        </table>
      </Card>
    </div>
  );
}

/** Bookmap-style canvas: x = time (1 Hz samples), y = price, intensity = resting size (log). Trades as dots. */
function Heatmap({ data }: { data: any }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const cv = ref.current;
    if (!cv || !data?.columns?.length) return;
    const W = cv.clientWidth, H = cv.clientHeight, dpr = devicePixelRatio || 1;
    cv.width = W * dpr; cv.height = H * dpr;
    const g = cv.getContext('2d')!;
    g.scale(dpr, dpr);
    g.fillStyle = '#05070a'; g.fillRect(0, 0, W, H);
    const cols = data.columns;
    const mids = cols.map((c: any) => c.mid);
    const lo0 = Math.min(...mids), hi0 = Math.max(...mids);
    const pad = Math.max((hi0 - lo0) * 0.6, hi0 * 0.0015);
    const lo = lo0 - pad, hi = hi0 + pad;
    const y = (p: number) => H - ((p - lo) / (hi - lo)) * H;
    const t0 = cols[0].t, t1 = cols[cols.length - 1].t + 1000;
    const x = (t: number) => ((t - t0) / (t1 - t0)) * (W - 60);
    let maxS = 0;
    for (const c of cols) for (const [, s] of [...c.bids, ...c.asks]) maxS = Math.max(maxS, s);
    const lmax = Math.log1p(maxS);
    const cw = Math.max(1, (W - 60) / cols.length + 0.5);
    const rowH = Math.max(1.5, H / 160);
    for (const c of cols) {
      const xx = x(c.t);
      for (const [p, s] of c.bids) { if (p < lo || p > hi) continue; const k = Math.log1p(s) / lmax; g.fillStyle = `rgba(${Math.round(30 + 225 * k)},${Math.round(80 + 140 * k)},${Math.round(180 * (1 - k))},${0.15 + 0.85 * k})`; g.fillRect(xx, y(p) - rowH / 2, cw, rowH); }
      for (const [p, s] of c.asks) { if (p < lo || p > hi) continue; const k = Math.log1p(s) / lmax; g.fillStyle = `rgba(${Math.round(30 + 225 * k)},${Math.round(80 + 140 * k)},${Math.round(180 * (1 - k))},${0.15 + 0.85 * k})`; g.fillRect(xx, y(p) - rowH / 2, cw, rowH); }
    }
    g.strokeStyle = '#ffffff'; g.lineWidth = 1.2; g.beginPath();
    // break the line where the recorder has no column (feed gap) instead of drawing across missing data
    cols.forEach((c: any, i: number) => (i && c.t - cols[i - 1].t <= 5000 ? g.lineTo(x(c.t), y(c.mid)) : g.moveTo(x(c.t), y(c.mid)))); g.stroke();
    g.fillStyle = 'rgba(255,255,255,0.04)';
    cols.forEach((c: any, i: number) => { if (i && c.t - cols[i - 1].t > 5000) g.fillRect(x(cols[i - 1].t), 0, x(c.t) - x(cols[i - 1].t), H); });
    const maxT = Math.max(1e-12, ...data.trades.map((t: any) => t[2]));
    for (const [ts, p, s, side] of data.trades) {
      if (ts < t0) continue;
      g.fillStyle = side > 0 ? 'rgba(31,209,138,.85)' : side < 0 ? 'rgba(255,77,94,.85)' : '#aaa';
      g.beginPath(); g.arc(x(ts), y(p), 1.5 + 9 * Math.sqrt(s / maxT), 0, Math.PI * 2); g.fill();
    }
    g.fillStyle = '#8b97a5'; g.font = '10px ui-monospace, Menlo, monospace';
    for (let k = 0; k <= 8; k++) { const p = lo + ((hi - lo) * k) / 8; g.fillText(p.toPrecision(7), W - 56, y(p) + 3); }
    g.fillText(new Date(t0).toISOString().slice(11, 19), 4, H - 4);
    g.fillText(new Date(t1).toISOString().slice(11, 19), W - 120, H - 4);
  }, [data]);
  if (!data) return <div className="empty">loading…</div>;
  if (!data.columns.length) return <div className="empty">{data.note ?? 'No samples yet'} — the recorder samples the live book once per second from server start; history before that is not reconstructed.</div>;
  return <canvas ref={ref} className="heat-canvas" style={{ position: 'absolute', inset: 0 }} />;
}

export function DerivPage() {
  const { data } = usePoll<any>('/derivs', 5000);
  const [symb, setSym] = useState('PF_XBTUSD');
  const fh = usePoll<any>(`/funding?symbol=${symb}`, 300_000, [symb]).data;
  const p = data?.perps.find((x: any) => x.symbol === symb);
  const fund = useMemo(() => fh ? [{ name: 'funding', type: 'hist' as const, data: fh.rates.slice(-24 * 14).map((r: any) => ({ t: r.t ?? Date.parse(r.timestamp), v: r.rel })) }] : [], [fh]);
  const oi = useMemo(() => p ? [{ name: 'OI', data: p.history.map((h: any) => ({ t: h.t, v: h.oi })), color: '#3ea6ff' }, { name: 'Mark', scale: 'left' as const, data: p.history.map((h: any) => ({ t: h.t, v: h.mark })), color: '#5d6977' }] : [], [p]);
  return (
    <div className="grid" style={{ gridTemplateColumns: '1.3fr 1fr', gridTemplateRows: '1fr 1fr', height: '100%', padding: 6 }}>
      <Card title={`Perpetuals — ${data?.venue ?? ''}`} style={{ gridRow: 'span 2' }} bodyStyle={{ padding: 0 }}>
        <table className="t">
          <thead><tr><th>Contract</th><th className="r">Mark</th><th className="r">Index</th><th className="r">Basis</th><th className="r">Fund 1h</th><th className="r">Ann.</th><th className="r">Pred.</th><th className="r">OI</th><th className="r">OI USD</th><th className="r" title="Time since the last trade on this contract">Last trade</th></tr></thead>
          <tbody>
            {data?.perps.map((x: any) => (
              <tr key={x.symbol} className={x.symbol === symb ? 'sel' : ''} onClick={() => { setSym(x.symbol); select(`coinbase:${x.asset}-USD`); }} style={{ cursor: 'pointer' }}>
                <td className="amb">{x.symbol}</td><td className="r">{px(x.mark)}</td><td className="r">{px(x.index)}</td>
                <td className={`r ${cls(x.mark - x.index)}`}>{ok(x.index) ? `${(((x.mark - x.index) / x.index) * 1e4).toFixed(1)}bp` : '—'}</td>
                <td className={`r ${cls(x.fundingRelHourly)}`}>{pct(x.fundingRelHourly, 4)}</td>
                <td className={`r ${cls(x.fundingRelHourly)}`}>{pct(x.fundingRelHourly * 24 * 365, 1)}</td>
                <td className="r dim">{pct(x.fundingRelHourlyPred, 4)}</td>
                <td className="r">{qty(x.openInterest)}</td><td className="r">{usd(x.oiUsd)}</td><td className="r dim">{ago(x.lastTradeTs ?? x.ts)}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="note" style={{ padding: 6 }}>Relative funding per 1h interval as reported by Kraken Futures; annualized = ×8760 (simple). Unavailable: {Object.entries(data?.blocked ?? {}).map(([k, v]) => `${k} (${v})`).join('; ')}.</div>
      </Card>
      <Card title={`Funding history ${symb} (14d)`} right={<span className="dim2">Kraken Futures historicalfundingrates</span>}>{fund.length ? <MiniChart series={fund} percent /> : <div className="empty">loading…</div>}</Card>
      <Card title={`Open interest ${symb}`} right={<span className="dim2">sampled each minute since server start</span>}>{p?.history.length ? <MiniChart series={oi} /> : <div className="empty">OI history accumulates from server start (1-min samples).</div>}</Card>
    </div>
  );
}

export function WhalePage() {
  const intel = useStore((s) => s.intel);
  const prints = intel.filter((i) => i.type === 'large_trade' || i.type === 'liquidation').slice(0, 300);
  return (
    <div className="page">
      <Card title="Large exchange prints (observed)" right={<span className="dim2">thresholds: BTC ≥ $250k · ETH ≥ $150k · others ≥ $50k per single trade</span>} bodyStyle={{ padding: 0 }}>
        <table className="t">
          <thead><tr><th>Time</th><th>Type</th><th>Instrument</th><th>Side</th><th className="r">Price</th><th className="r">USD</th><th>Source</th></tr></thead>
          <tbody>
            {prints.length === 0 && <tr><td colSpan={7} className="dim2">No prints above threshold observed since the page loaded.</td></tr>}
            {prints.map((i) => <tr key={i.id}><td>{tUtc(i.ts)}</td><td className="amb">{i.type}</td><td>{sym(i.meta?.instrumentId ?? '')}</td><td className={i.meta?.side === 'buy' ? 'up' : 'dn'}>{i.meta?.side}</td><td className="r">{px(i.meta?.price)}</td><td className="r">{usd(i.meta?.usd)}</td><td className="dim">{i.source}</td></tr>)}
          </tbody>
        </table>
      </Card>
    </div>
  );
}
