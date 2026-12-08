// Candles with the bot's own trades drawn on top: BUY / SELL arrows at the fills, a line from each buy to its sell
// (green = made money, red = lost), and the open position's entry, stop and target. Candles are Coinbase official
// bars; the trade marks come from the paper ledger.
import { useEffect, useRef } from 'react';
import { createChart, createTextWatermark, CandlestickSeries, HistogramSeries, LineSeries, LineStyle, createSeriesMarkers, CrosshairMode,
  type IChartApi, type ISeriesApi, type ISeriesMarkersPluginApi, type IPriceLine, type SeriesMarker, type Time, type UTCTimestamp } from 'lightweight-charts';
import type { Candle } from '../../../shared/types';
import { api } from '../lib/api';
import { socket } from '../lib/ws';
import { px, pct, sym } from '../lib/fmt';

const TF_SEC: Record<string, number> = { '1m': 60, '5m': 300, '15m': 900, '1h': 3600, '4h': 14400 };
const UP = '#19d68e', DN = '#ff4d61', SHORT_C = '#e040fb';
export interface TradeMark { id: string; side?: 'long' | 'short'; opened: number; closed?: number | null; entry: number; exit?: number | null; ret?: number | null; open?: boolean; stop?: number; target?: number; qty?: number }

export function TradeChart({ id, tf, trades, focus }: { id: string; tf: string; trades: TradeMark[]; focus?: string | null }) {
  const box = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const candles = useRef<ISeriesApi<'Candlestick'> | null>(null);
  const vol = useRef<ISeriesApi<'Histogram'> | null>(null);
  const markers = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const wm = useRef<ReturnType<typeof createTextWatermark<Time>> | null>(null);
  const lines = useRef<ISeriesApi<'Line'>[]>([]);
  const priceLines = useRef<IPriceLine[]>([]);
  const data = useRef<Candle[]>([]);
  const sec = TF_SEC[tf] ?? 300;
  const bucket = (ms: number) => (Math.floor(ms / 1000 / sec) * sec) as UTCTimestamp;

  useEffect(() => {
    const c = createChart(box.current!, {
      autoSize: true,
      layout: { background: { color: '#020304' }, textColor: '#8e9aa9', attributionLogo: false, fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 10 },
      grid: { vertLines: { color: '#0b0b0b' }, horzLines: { color: '#101010' } },
      crosshair: { mode: CrosshairMode.Normal, vertLine: { color: '#8e9aa955', labelBackgroundColor: '#263040' }, horzLine: { color: '#8e9aa955', labelBackgroundColor: '#263040' } },
      rightPriceScale: { borderColor: '#1a1a1a', scaleMargins: { top: 0.08, bottom: 0.18 } },
      timeScale: { borderColor: '#1a1a1a', timeVisible: true, secondsVisible: false, rightOffset: 8 },
      localization: { timeFormatter: (t: number) => new Date(t * 1000).toISOString().slice(0, 16).replace('T', ' ') + 'Z' },
    });
    chart.current = c;
    wm.current = createTextWatermark(c.panes()[0], { horzAlign: 'center', vertAlign: 'center', lines: [{ text: '', color: 'rgba(142,154,169,0.055)', fontSize: 64, fontStyle: 'bold' }] });
    candles.current = c.addSeries(CandlestickSeries, { upColor: '#19d68e', downColor: '#ff4d61', borderVisible: false, wickUpColor: '#19d68e99', wickDownColor: '#ff4d6199', priceLineColor: '#ff8f1f' });
    vol.current = c.addSeries(HistogramSeries, { priceScaleId: 'vol', priceFormat: { type: 'volume' }, lastValueVisible: false, priceLineVisible: false });
    c.priceScale('vol').applyOptions({ scaleMargins: { top: 0.85, bottom: 0 } });
    markers.current = createSeriesMarkers(candles.current, []);
    return () => { c.remove(); chart.current = null; };
  }, []);

  // candles (+ live updates)
  useEffect(() => {
    let alive = true;
    wm.current?.applyOptions({ lines: [{ text: `${sym(id)} · ${tf} · BOT TRADES`, color: 'rgba(142,154,169,0.055)', fontSize: 56, fontStyle: 'bold' }] });
    const draw = () => {
      candles.current?.setData(data.current.map((b) => ({ time: (b.t / 1000) as UTCTimestamp, open: b.o, high: b.h, low: b.l, close: b.c })));
      vol.current?.setData(data.current.map((b) => ({ time: (b.t / 1000) as UTCTimestamp, value: b.v, color: b.c >= b.o ? 'rgba(19,224,138,.28)' : 'rgba(255,61,85,.28)' })));
    };
    data.current = []; draw();
    api(`/candles?id=${encodeURIComponent(id)}&tf=${tf}&limit=1500`).then((r) => { if (!alive) return; data.current = r.candles; draw(); overlay(); fit(); });
    const unsub = socket.sub('candle', id, tf);
    const off = socket.on('candle', (d) => {
      if (!alive || d.id !== id || d.tf !== tf) return;
      const bar: Candle = d.bar, arr = data.current, last = arr[arr.length - 1];
      if (!last) return;
      if (bar.t === last.t) arr[arr.length - 1] = { ...last, h: Math.max(last.h, bar.h), l: Math.min(last.l, bar.l), c: bar.c, v: Math.max(last.v, bar.v) };
      else if (bar.t > last.t) arr.push({ ...bar }); else return;
      const b = arr[arr.length - 1];
      candles.current?.update({ time: (b.t / 1000) as UTCTimestamp, open: b.o, high: b.h, low: b.l, close: b.c });
      vol.current?.update({ time: (b.t / 1000) as UTCTimestamp, value: b.v, color: b.c >= b.o ? 'rgba(19,224,138,.28)' : 'rgba(255,61,85,.28)' });
    });
    return () => { alive = false; unsub(); off(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, tf]);

  // trade overlay
  useEffect(() => { overlay(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [trades, tf]);
  useEffect(() => { fit(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [focus]);

  function overlay() {
    const c = chart.current, s = candles.current;
    if (!c || !s) return;
    for (const l of lines.current) { try { c.removeSeries(l); } catch {} }
    lines.current = [];
    for (const pl of priceLines.current) { try { s.removePriceLine(pl); } catch {} }
    priceLines.current = [];
    if (!data.current.length) return;
    const first = data.current[0].t / 1000;
    const mk: SeriesMarker<Time>[] = [];
    for (const t of trades) {
      const tb = bucket(t.opened);
      if (tb < first) continue;
      const sh = t.side === 'short'; // a short sells first (arrow down, above the bar) and covers with a buy
      mk.push(sh ? { time: tb, position: 'aboveBar', shape: 'arrowDown', color: SHORT_C, text: `SHORT ${px(t.entry)}`, size: 1.4 }
        : { time: tb, position: 'belowBar', shape: 'arrowUp', color: UP, text: `BUY ${px(t.entry)}`, size: 1.4 });
      if (t.open) {
        priceLines.current.push(s.createPriceLine({ price: t.entry, color: '#ffffff', lineWidth: 1, lineStyle: LineStyle.Dashed, axisLabelVisible: true, title: sh ? 'BOT SHORT' : 'BOT ENTRY' }));
        if (t.stop) priceLines.current.push(s.createPriceLine({ price: t.stop, color: DN, lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: true, title: 'STOP' }));
        if (t.target) priceLines.current.push(s.createPriceLine({ price: t.target, color: UP, lineWidth: 1, lineStyle: LineStyle.Dotted, axisLabelVisible: true, title: 'TARGET' }));
        continue;
      }
      if (t.closed == null || t.exit == null) continue;
      const xb = bucket(t.closed);
      const win = (t.ret ?? (sh ? t.entry - t.exit : t.exit - t.entry)) >= 0;
      mk.push(sh ? { time: xb, position: 'belowBar', shape: 'arrowUp', color: win ? UP : DN, text: `COVER ${pct(t.ret ?? null)}`, size: 1.4 }
        : { time: xb, position: 'aboveBar', shape: 'arrowDown', color: win ? UP : DN, text: `SELL ${pct(t.ret ?? null)}`, size: 1.4 });
      if (xb > tb) {
        const l = c.addSeries(LineSeries, { color: win ? UP : DN, lineWidth: 2, lineStyle: LineStyle.Dashed, lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false });
        l.setData([{ time: tb, value: t.entry }, { time: xb, value: t.exit }]);
        lines.current.push(l);
      }
    }
    mk.sort((a, b) => (a.time as number) - (b.time as number));
    markers.current?.setMarkers(mk);
  }

  function fit() {
    const c = chart.current;
    if (!c || !data.current.length) return;
    const t = trades.find((x) => x.id === focus);
    if (t) {
      const from = bucket(t.opened) - sec * 40, to = (t.closed ? bucket(t.closed) : bucket(Date.now())) + sec * 40;
      c.timeScale().setVisibleRange({ from: from as UTCTimestamp, to: to as UTCTimestamp });
      return;
    }
    // default: from a little before the first trade on this asset to now (or the last ~300 bars)
    const firstTrade = trades.length ? Math.min(...trades.map((x) => x.opened)) : null;
    const last = data.current[data.current.length - 1].t / 1000;
    const from = firstTrade ? Math.max(data.current[0].t / 1000, bucket(firstTrade) - sec * 60) : last - sec * 300;
    c.timeScale().setVisibleRange({ from: from as UTCTimestamp, to: (last + sec * 6) as UTCTimestamp });
  }

  return <div ref={box} style={{ position: 'absolute', inset: 0 }} />;
}
