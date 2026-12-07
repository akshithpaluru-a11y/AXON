// Order-flow products computed from REAL recorded data only:
//  - footprint: per-bar, per-price-bucket aggressive buy/sell volume from the live trade tape
//  - liquidity heatmap: time series of the live L2 book sampled once per second (coverage starts at boot)
// Coverage limits are returned with every response; nothing is back-filled with estimates.
import type { Timeframe } from '../../shared/timeframes';
import { bucketStart } from '../../shared/timeframes';
import { hub } from './hub';
import { now } from '../core/util';

export function footprint(id: string, tf: Timeframe, nBars = 30, tick?: number) {
  const tape = hub.tapes.get(id);
  const trades = tape?.buf ?? [];
  if (!trades.length) return { id, tf, tick: tick ?? null, coverageFrom: null, bars: [], note: 'no trades recorded yet for this instrument' };
  const last = trades[trades.length - 1].price;
  const step = tick ?? niceTick(last);
  const byBar = new Map<number, Map<number, { b: number; s: number; u: number }>>();
  const totals = new Map<number, { o: number; h: number; l: number; c: number; b: number; s: number; u: number; n: number }>();
  const cutoff = bucketStart(tf, now()) - (nBars - 1) * tfApprox(tf);
  for (const t of trades) {
    if (t.ts < cutoff) continue;
    const bt = bucketStart(tf, t.ts);
    const px = Math.floor(t.price / step) * step;
    let m = byBar.get(bt);
    if (!m) { m = new Map(); byBar.set(bt, m); totals.set(bt, { o: t.price, h: t.price, l: t.price, c: t.price, b: 0, s: 0, u: 0, n: 0 }); }
    const cell = m.get(px) ?? { b: 0, s: 0, u: 0 };
    const tot = totals.get(bt)!;
    if (t.side === 'buy') { cell.b += t.size; tot.b += t.size; } else if (t.side === 'sell') { cell.s += t.size; tot.s += t.size; } else { cell.u += t.size; tot.u += t.size; }
    m.set(px, cell);
    tot.h = Math.max(tot.h, t.price); tot.l = Math.min(tot.l, t.price); tot.c = t.price; tot.n++;
  }
  const bars = [...byBar.keys()].sort((a, b) => a - b).map((t) => {
    const cells = [...byBar.get(t)!.entries()].sort((a, b) => b[0] - a[0]).map(([p, v]) => ({ p, ...v }));
    const tot = totals.get(t)!;
    const poc = cells.reduce((best, c) => (c.b + c.s + c.u > best.b + best.s + best.u ? c : best), cells[0]);
    return { t, ...tot, delta: tot.b - tot.s, poc: poc?.p ?? null, cells };
  });
  return { id, tf, tick: step, coverageFrom: tape!.first, bars, sideMethod: 'exchange-reported aggressor side', note: 'Built from the live trade tape recorded by AXON; bars before coverageFrom are partial.' };
}

function tfApprox(tf: Timeframe) { const m: Record<string, number> = { '1s': 1e3, '5s': 5e3, '15s': 15e3, '30s': 30e3, '1m': 6e4, '3m': 18e4, '5m': 3e5, '15m': 9e5, '30m': 18e5, '1h': 36e5 }; return m[tf] ?? 36e5; }

export function niceTick(price: number) {
  const raw = price * 0.0002; // ~2 bps buckets
  const p = 10 ** Math.floor(Math.log10(raw));
  const n = raw / p;
  return (n < 2 ? 1 : n < 5 ? 2 : 5) * p;
}

// ---------- liquidity heatmap recorder ----------
interface Column { t: number; mid: number; bids: [number, number][]; asks: [number, number][] }
const HEAT_CAP = 1800; // 30 minutes at 1 Hz
const heat = new Map<string, Column[]>();
let heatTimer: ReturnType<typeof setInterval> | null = null;

export function startHeatmapRecorder(ids: string[]) {
  heatTimer = setInterval(() => {
    for (const id of ids) {
      const b = hub.books.get(id);
      if (!b?.valid || !b.bids[0] || !b.asks[0] || now() - b.ts > 3000) continue; // gaps stay gaps
      const col: Column = { t: Math.floor(now() / 1000) * 1000, mid: (b.bids[0].p + b.asks[0].p) / 2, bids: b.bids.slice(0, 50).map((l) => [l.p, l.s]), asks: b.asks.slice(0, 50).map((l) => [l.p, l.s]) };
      let arr = heat.get(id);
      if (!arr) { arr = []; heat.set(id, arr); }
      arr.push(col);
      if (arr.length > HEAT_CAP) arr.splice(0, arr.length - HEAT_CAP);
    }
  }, 1000);
}
export const stopHeatmapRecorder = () => heatTimer && clearInterval(heatTimer);

export function heatmap(id: string, seconds = 600) {
  const arr = heat.get(id) ?? [];
  const from = now() - seconds * 1000;
  const cols = arr.filter((c) => c.t >= from);
  const trades = (hub.tapes.get(id)?.since(from) ?? []).map((t) => [t.ts, t.price, t.size, t.side === 'buy' ? 1 : t.side === 'sell' ? -1 : 0]);
  return { id, columns: cols, trades, coverageFrom: arr[0]?.t ?? null, depthLevels: 50, source: 'Live L2 book sampled at 1 Hz by AXON (top 50 levels per side); trades from live tape', note: cols.length ? undefined : 'No book samples recorded yet' };
}
