// CHART: single or multi-chart (1 / 2 / 4) with per-slot instruments, plus a live depth ladder.
import { useEffect, useState } from 'react';
import { useStore } from '../lib/store';
import { socket } from '../lib/ws';
import { px, qty, sym, bps } from '../lib/fmt';
import { Chart } from '../components/Chart';

const EMPTY: any[] = [];

export function ChartPage() {
  const sel = useStore((s) => s.selected);
  const insts = useStore((s) => s.instruments?.instruments) ?? EMPTY;
  const [n, setN] = useState<number>(() => Number(localStorage.getItem('axon.mc') ?? 1));
  const [slots, setSlots] = useState<string[]>(() => JSON.parse(localStorage.getItem('axon.slots') ?? '["coinbase:ETH-USD","coinbase:SOL-USD","kraken:BTC/USD"]'));
  const [book, setBook] = useState(true);
  useEffect(() => { localStorage.setItem('axon.mc', String(n)); }, [n]);
  useEffect(() => { localStorage.setItem('axon.slots', JSON.stringify(slots)); }, [slots]);
  const ids = [sel, ...slots].slice(0, n);
  const spot = insts.filter((i: any) => i.type === 'spot');
  return (
    <div className="col" style={{ height: '100%' }}>
      <div className="chart-tb" style={{ borderBottom: '1px solid var(--line2)' }}>
        <span className="dim2">LAYOUT</span>
        {[1, 2, 4].map((k) => <button key={k} className={n === k ? 'on' : ''} onClick={() => setN(k)}>{k === 1 ? '1×1' : k === 2 ? '1×2' : '2×2'}</button>)}
        {n > 1 && slots.slice(0, n - 1).map((s, i) => (
          <select key={i} value={s} onChange={(e) => setSlots((x) => x.map((y, j) => (j === i ? e.target.value : y)))}>
            {spot.map((x: any) => <option key={x.id} value={x.id}>{x.id}</option>)}
          </select>
        ))}
        <span className="sep" />
        <button className={book ? 'on' : ''} onClick={() => setBook(!book)}>depth ladder</button>
      </div>
      <div className="row grow" style={{ alignItems: 'stretch', minHeight: 0, gap: 0 }}>
        <div className="grow" style={{ display: 'grid', gridTemplateColumns: n >= 2 ? '1fr 1fr' : '1fr', gridTemplateRows: n === 4 ? '1fr 1fr' : '1fr', gap: 2, background: 'var(--line)', minHeight: 0 }}>
          {ids.map((id, i) => <div key={`${i}-${id}`} style={{ background: 'var(--bg)', minHeight: 0, minWidth: 0, display: 'flex' }}><Chart id={id} storageKey={`slot${i}`} compact={n > 1} initialTf={i === 0 ? '1h' : '15m'} /></div>)}
        </div>
        {book && <div style={{ width: 230, borderLeft: '1px solid var(--line)', flex: 'none' }}><Ladder id={sel} /></div>}
      </div>
    </div>
  );
}

export function Ladder({ id, rows = 22 }: { id: string; rows?: number }) {
  const [b, setB] = useState<any>(null);
  useEffect(() => {
    setB(null);
    const un = socket.sub('book', id);
    const off = socket.on('book', (d) => { if (d.id === id) setB(d); });
    return () => { un(); off(); };
  }, [id]);
  // tick once a second so the age badge keeps counting when a dead feed stops sending updates
  const [, tick] = useState(0);
  useEffect(() => { const t = setInterval(() => tick((n) => n + 1), 1000); return () => clearInterval(t); }, []);
  if (!b) return <div className="empty">{id.startsWith('binanceus') ? 'Binance.US book not subscribed (ticker + trades only).' : 'waiting for book…'}</div>;
  const asks = b.asks.slice(0, rows).reverse(), bids = b.bids.slice(0, rows);
  const max = Math.max(...asks.map((l: any) => l.s), ...bids.map((l: any) => l.s), 1e-12);
  const mid = b.bids[0] && b.asks[0] ? (b.bids[0].p + b.asks[0].p) / 2 : null;
  const spread = mid ? ((b.asks[0].p - b.bids[0].p) / mid) * 1e4 : null;
  return (
    <div className="col" style={{ height: '100%', fontSize: 11 }}>
      <div className="ph"><span className="ttl">BOOK {sym(id)}</span><div className="sp">{(() => {
        const age = Date.now() - b.ts;
        if (!b.valid) return <span className="b fail" title={b.reason}>invalid</span>;
        if (age > 5000) return <span className="b warn" title="No book update within the 5s quote-age limit; the risk gate rejects orders against this book.">stale {age < 120_000 ? `${Math.round(age / 1000)}s` : `${Math.round(age / 60_000)}m`}</span>;
        return <span className="b ok">live</span>;
      })()}</div></div>
      <div className="ob-row dim2" style={{ fontSize: 9.5 }}><span>PRICE</span><span className="r">SIZE</span><span className="r">CUM</span></div>
      <div className="grow" style={{ overflow: 'hidden' }}>
        {asks.map((l: any, i: number) => <div key={'a' + i} className="ob-row"><div className="depth" style={{ width: `${(l.s / max) * 100}%`, background: 'var(--dn)' }} /><span className="dn">{px(l.p, mid ?? l.p)}</span><span className="r">{qty(l.s)}</span><span className="r dim">{qty(asks.slice(i).reduce((a: number, x: any) => a + x.s, 0))}</span></div>)}
        <div className="ob-row" style={{ background: 'var(--bg3)', fontWeight: 700 }}><span className="amb">{px(mid)}</span><span className="r dim">spread</span><span className="r">{bps(spread, 2)}</span></div>
        {bids.map((l: any, i: number) => <div key={'b' + i} className="ob-row"><div className="depth" style={{ width: `${(l.s / max) * 100}%`, background: 'var(--up)' }} /><span className="up">{px(l.p, mid ?? l.p)}</span><span className="r">{qty(l.s)}</span><span className="r dim">{qty(bids.slice(0, i + 1).reduce((a: number, x: any) => a + x.s, 0))}</span></div>)}
      </div>
      <div className="note" style={{ padding: '2px 6px' }}>L2 last update {new Date(b.ts).toISOString().slice(11, 23)}Z{id.startsWith('kraken') ? ' · CRC32 verified' : ''}</div>
    </div>
  );
}
