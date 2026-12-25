// Professional chart: real candles only (REST history + live forming bar over WS), 1s–1M, chart types, log
// scale, indicators (shared, unit-tested implementations), persistent drawings, server-side alerts, paper
// position levels and fill markers. Source, coverage and staleness are always labelled.
import { useEffect, useMemo, useRef, useState } from 'react';
import { createChart, createTextWatermark, CandlestickSeries, BarSeries, LineSeries, AreaSeries, HistogramSeries, createSeriesMarkers, PriceScaleMode, CrosshairMode,
  type IChartApi, type ISeriesApi, type UTCTimestamp, type IPriceLine, type ISeriesMarkersPluginApi, type ITextWatermarkPluginApi, type Time } from 'lightweight-charts';
import type { Candle } from '../../../shared/types';
import { ema, sma, bollinger, rsi, macd, vwap, ichimoku, heikinAshi } from '../../../shared/indicators';
import { api, post, put, del } from '../lib/api';
import { socket } from '../lib/ws';
import { useStore } from '../lib/store';
import { px, pct, cls, ago, sym, stopNow } from '../lib/fmt';
import { DrawingsPrimitive, type Drawing, type DrawType } from '../lib/drawings';

export const TFS = ['1s', '5s', '15s', '30s', '1m', '3m', '5m', '15m', '30m', '1h', '4h', '1d', '1w', '1M'] as const;
const TF_SEC: Record<string, number> = { '1s': 1, '5s': 5, '15s': 15, '30s': 30, '1m': 60, '3m': 180, '5m': 300, '15m': 900, '30m': 1800, '1h': 3600, '4h': 14400, '1d': 86400, '1w': 604800, '1M': 2592000 };
type ChartType = 'candle' | 'bar' | 'line' | 'area' | 'heikin';
const IND = ['VOL', 'EMA20', 'EMA50', 'EMA200', 'BB', 'VWAP', 'ICHI', 'RSI', 'MACD'] as const;
type Ind = (typeof IND)[number];
const COL = { up: '#19d68e', dn: '#ff4d61', grid: '#0b1118', tx: '#8f9cab', amber: '#ff8f1f', blue: '#3a8dff', violet: '#b18cff', cyan: '#22d3ee', pink: '#f472b6' };
const VUP = 'rgba(19,224,138,.38)', VDN = 'rgba(255,61,85,.38)';
const COMPACT_TFS = ['1m', '5m', '15m', '1h', '4h', '1d'];

const ts = (ms: number) => Math.floor(ms / 1000) as UTCTimestamp;
const line = (vals: number[], times: number[]) => vals.map((v, i) => (Number.isFinite(v) ? { time: ts(times[i]), value: v } : { time: ts(times[i]) })) as any[];

export function Chart({ id, initialTf = '1h', storageKey = 'main', compact = false }: { id: string; initialTf?: string; storageKey?: string; compact?: boolean }) {
  const box = useRef<HTMLDivElement>(null);
  const chartRef = useRef<IChartApi | null>(null);
  const mainRef = useRef<ISeriesApi<any> | null>(null);
  const volRef = useRef<ISeriesApi<'Histogram'> | null>(null);
  const indRef = useRef<ISeriesApi<any>[]>([]);
  const dataRef = useRef<Candle[]>([]);
  const drawRef = useRef<DrawingsPrimitive | null>(null);
  const markersRef = useRef<ISeriesMarkersPluginApi<Time> | null>(null);
  const linesRef = useRef<IPriceLine[]>([]);
  const loadingMore = useRef(false);
  const exhausted = useRef(false);
  const pendingA = useRef<{ t: number; p: number } | null>(null);
  const wmRef = useRef<ITextWatermarkPluginApi<Time> | null>(null);

  const [tf, setTf] = useState<string>(() => localStorage.getItem(`axon.tf.${storageKey}`) ?? initialTf);
  const [type, setType] = useState<ChartType>(() => (localStorage.getItem(`axon.ct.${storageKey}`) as ChartType) ?? 'candle');
  const [logScale, setLog] = useState(false);
  const [inds, setInds] = useState<Set<Ind>>(() => new Set(JSON.parse(localStorage.getItem(`axon.ind2.${storageKey}`) ?? (compact ? '["VOL","EMA20","EMA50","RSI"]' : '["VOL","EMA20","EMA50","BB","RSI","MACD"]'))));
  const [tool, setTool] = useState<DrawType | 'alert' | null>(null);
  const [meta, setMeta] = useState<any>(null);
  const [err, setErr] = useState<string | null>(null);
  const [hover, setHover] = useState<Candle | null>(null);
  const [ver, setVer] = useState(0); // bumps when data replaced
  const [ctx, setCtx] = useState<{ x: number; y: number; price: number } | null>(null);
  const ordersTick = useStore((s) => s.ordersTick);
  const drawKey = `${id}`;
  // Callbacks registered once (chart events, WS) read the latest props/state through this ref.
  const S = useRef({ id, tf, type, inds });
  S.current = { id, tf, type, inds };

  useEffect(() => { localStorage.setItem(`axon.tf.${storageKey}`, tf); }, [tf, storageKey]);
  useEffect(() => { localStorage.setItem(`axon.ct.${storageKey}`, type); }, [type, storageKey]);
  useEffect(() => { localStorage.setItem(`axon.ind2.${storageKey}`, JSON.stringify([...inds])); }, [inds, storageKey]);

  // ---- chart lifecycle
  useEffect(() => {
    const chart = createChart(box.current!, {
      autoSize: true,
      layout: { background: { color: '#020304' }, textColor: COL.tx, attributionLogo: false, fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 10, panes: { separatorColor: '#16202b' } },
      grid: { vertLines: { color: COL.grid }, horzLines: { color: COL.grid } },
      crosshair: { mode: CrosshairMode.Normal, vertLine: { color: '#8e9aa955', labelBackgroundColor: '#263040' }, horzLine: { color: '#8e9aa955', labelBackgroundColor: '#263040' } },
      rightPriceScale: { borderColor: '#16202b' },
      timeScale: { borderColor: '#16202b', timeVisible: true, secondsVisible: false, rightOffset: 6 },
      localization: { timeFormatter: (t: number) => new Date(t * 1000).toISOString().slice(0, 19).replace('T', ' ') + 'Z' },
    });
    chartRef.current = chart;
    wmRef.current = createTextWatermark(chart.panes()[0], { horzAlign: 'center', vertAlign: 'center', lines: [{ text: '', color: 'rgba(142,154,169,0.055)', fontSize: compact ? 42 : 72, fontStyle: 'bold' }] });
    drawRef.current = new DrawingsPrimitive(() => dataRef.current.map((c) => c.t / 1000), () => TF_SEC[S.current.tf] ?? 60);
    chart.subscribeCrosshairMove((p) => {
      const d = p.time ? dataRef.current.find((c) => c.t / 1000 === p.time) ?? null : null;
      setHover(d);
      const dp = drawRef.current;
      if (dp && pendingA.current && p.point && p.logical !== undefined && mainRef.current) {
        const price = mainRef.current.coordinateToPrice(p.point.y);
        const t = dp.timeOf(p.logical as number);
        if (price !== null && t !== null && dp.preview) { dp.preview.b = { t, p: price }; dp.update(); }
      }
    });
    chart.timeScale().subscribeVisibleLogicalRangeChange((r) => { if (r && r.from < 10) void loadMore(); });
    return () => { chart.remove(); chartRef.current = null; mainRef.current = null; volRef.current = null; indRef.current = []; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // ---- main series per chart type
  useEffect(() => {
    const chart = chartRef.current!;
    if (mainRef.current) { try { mainRef.current.detachPrimitive(drawRef.current!); } catch {} chart.removeSeries(mainRef.current); }
    const common = { priceLineColor: COL.amber, lastValueVisible: true };
    const s = type === 'line' ? chart.addSeries(LineSeries, { ...common, color: COL.amber, lineWidth: 2 })
      : type === 'area' ? chart.addSeries(AreaSeries, { ...common, lineColor: COL.amber, topColor: 'rgba(255,176,0,.25)', bottomColor: 'rgba(255,176,0,0)' })
      : type === 'bar' ? chart.addSeries(BarSeries, { ...common, upColor: COL.up, downColor: COL.dn })
      : chart.addSeries(CandlestickSeries, { ...common, upColor: COL.up, downColor: COL.dn, borderVisible: false, wickUpColor: COL.up, wickDownColor: COL.dn });
    mainRef.current = s;
    s.attachPrimitive(drawRef.current!);
    markersRef.current = createSeriesMarkers(s, []);
    linesRef.current = [];
    renderAll();
    void refreshOverlays();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [type]);

  useEffect(() => { mainRef.current?.priceScale().applyOptions({ mode: logScale ? PriceScaleMode.Logarithmic : PriceScaleMode.Normal }); }, [logScale, type]);
  useEffect(() => { chartRef.current?.applyOptions({ timeScale: { secondsVisible: TF_SEC[tf] < 60 } }); }, [tf]);
  useEffect(() => { wmRef.current?.applyOptions({ lines: [{ text: `${sym(id)} · ${tf}`, color: 'rgba(142,154,169,0.055)', fontSize: compact ? 42 : 72, fontStyle: 'bold' }] }); }, [id, tf, compact]);

  // ---- data load + live subscription
  useEffect(() => {
    let alive = true;
    exhausted.current = false;
    dataRef.current = [];
    setMeta(null); setErr(null);
    renderAll();
    api(`/candles?id=${encodeURIComponent(id)}&tf=${tf}&limit=${compact ? 400 : 1000}`).then((r) => {
      if (!alive) return;
      dataRef.current = r.candles;
      setMeta(r.meta);
      renderAll();
      chartRef.current?.timeScale().scrollToRealTime();
      setVer((v) => v + 1);
    }).catch((e) => alive && setErr(e.message));
    const unsub = socket.sub('candle', id, tf);
    let lastInd = 0;
    const off = socket.on('candle', (d) => {
      if (d.id !== id || d.tf !== tf || !alive) return;
      const bar: Candle = d.bar;
      const arr = dataRef.current;
      const last = arr[arr.length - 1];
      if (!last) return;
      let merged: Candle;
      if (bar.t === last.t) merged = arr[arr.length - 1] = { ...last, h: Math.max(last.h, bar.h), l: Math.min(last.l, bar.l), c: bar.c, v: Math.max(last.v, bar.v), complete: false };
      else if (bar.t > last.t) { merged = { ...bar }; arr.push(merged); }
      else return;
      if (S.current.type === 'heikin' || Date.now() - lastInd > 1000) { lastInd = Date.now(); renderAll(false); }
      else {
        mainRef.current?.update(toMain(merged));
        volRef.current?.update({ time: ts(merged.t), value: merged.v, color: merged.c >= merged.o ? VUP : VDN });
      }
    });
    void loadDrawings();
    return () => { alive = false; unsub(); off(); };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, tf]);

  useEffect(() => { renderAll(false); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [inds]);
  useEffect(() => { void refreshOverlays(); /* eslint-disable-next-line react-hooks/exhaustive-deps */ }, [id, ordersTick, ver]);

  function toMain(c: Candle): any {
    const ty = S.current.type;
    return ty === 'line' || ty === 'area' ? { time: ts(c.t), value: c.c } : { time: ts(c.t), open: c.o, high: c.h, low: c.l, close: c.c };
  }

  function renderAll(keepRange = true) {
    const chart = chartRef.current, main = mainRef.current;
    if (!chart || !main) return;
    const data = dataRef.current;
    const { type, inds, tf } = S.current;
    const range = keepRange ? null : chart.timeScale().getVisibleLogicalRange();
    const src = type === 'heikin' ? heikinAshi(data) : data;
    main.setData(src.map(toMain));
    // rebuild indicator series
    for (const s of indRef.current) chart.removeSeries(s);
    indRef.current = [];
    if (volRef.current) { chart.removeSeries(volRef.current); volRef.current = null; }
    while (chart.panes().length > 1) chart.removePane(chart.panes().length - 1);
    const times = data.map((c) => c.t), close = data.map((c) => c.c);
    const add = (vals: number[], color: string, pane = 0, width = 1, t = times) => { const s = chart.addSeries(LineSeries, { color, lineWidth: width as any, priceLineVisible: false, lastValueVisible: false, crosshairMarkerVisible: false }, pane); s.setData(line(vals, t)); indRef.current.push(s); return s; };
    if (inds.has('VOL')) {
      const v = chart.addSeries(HistogramSeries, { priceScaleId: 'vol', priceFormat: { type: 'volume' }, lastValueVisible: false, priceLineVisible: false });
      v.priceScale().applyOptions({ scaleMargins: { top: 0.82, bottom: 0 } });
      v.setData(data.map((c) => ({ time: ts(c.t), value: c.v, color: c.c >= c.o ? VUP : VDN })));
      volRef.current = v;
    }
    if (data.length) {
      if (inds.has('EMA20')) add(ema(close, 20), COL.blue);
      if (inds.has('EMA50')) add(ema(close, 50), COL.violet);
      if (inds.has('EMA200')) add(ema(close, 200), COL.pink, 0, 2);
      if (inds.has('BB')) { const b = bollinger(close, 20, 2); add(b.upper, 'rgba(34,211,238,.55)'); add(b.mid, 'rgba(255,210,63,.45)'); add(b.lower, 'rgba(34,211,238,.55)'); }
      if (inds.has('VWAP') && TF_SEC[tf] < 86400) add(vwap(data), COL.cyan, 0, 2);
      if (inds.has('ICHI')) {
        const ic = ichimoku(data.map((c) => c.h), data.map((c) => c.l), close);
        const step = (TF_SEC[tf] ?? 60) * 1000;
        const ext = [...times, ...Array.from({ length: ic.displacement }, (_, k) => times[times.length - 1] + (k + 1) * step)];
        add(ic.tenkan, '#3ea6ff'); add(ic.kijun, '#ff8c00'); add(ic.spanA, 'rgba(19,224,138,.7)', 0, 1, ext); add(ic.spanB, 'rgba(255,61,85,.7)', 0, 1, ext);
      }
      let pane = 1;
      if (inds.has('RSI')) {
        const s = add(rsi(close, 14), COL.cyan, pane, 1);
        s.createPriceLine({ price: 70, color: 'rgba(255,61,85,.55)', lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: '70' });
        s.createPriceLine({ price: 30, color: 'rgba(19,224,138,.55)', lineWidth: 1, lineStyle: 2, axisLabelVisible: true, title: '30' });
        pane++;
      }
      if (inds.has('MACD')) {
        const m = macd(close);
        const h = chart.addSeries(HistogramSeries, { priceLineVisible: false, lastValueVisible: false }, pane);
        h.setData(m.hist.map((v, i) => (Number.isFinite(v) ? { time: ts(times[i]), value: v, color: v >= 0 ? (v >= (m.hist[i - 1] ?? -Infinity) ? '#19d68e' : 'rgba(19,224,138,.4)') : (v <= (m.hist[i - 1] ?? Infinity) ? '#ff4d61' : 'rgba(255,61,85,.4)') } : { time: ts(times[i]) })) as any);
        indRef.current.push(h);
        add(m.line, COL.blue, pane); add(m.signal, COL.amber, pane);
      }
      for (const p of chart.panes().slice(1)) p.setStretchFactor(0.35);
    }
    if (range) chart.timeScale().setVisibleLogicalRange(range);
    drawRef.current?.update();
  }

  async function loadMore() {
    if (loadingMore.current || exhausted.current || !dataRef.current.length || TF_SEC[S.current.tf] < 60) return;
    loadingMore.current = true;
    const { id, tf } = S.current;
    try {
      const first = dataRef.current[0].t;
      const r = await api(`/candles?id=${encodeURIComponent(id)}&tf=${tf}&end=${first}&limit=500`);
      const older = (r.candles as Candle[]).filter((c) => c.t < first);
      if (!older.length) { exhausted.current = true; return; }
      const range = chartRef.current?.timeScale().getVisibleLogicalRange();
      dataRef.current = [...older, ...dataRef.current];
      renderAll(false);
      if (range) chartRef.current?.timeScale().setVisibleLogicalRange({ from: range.from + older.length, to: range.to + older.length });
    } catch { /* keep what we have */ } finally { loadingMore.current = false; }
  }

  async function loadDrawings() {
    try { const r = await api(`/drawings/${encodeURIComponent(drawKey)}`); if (drawRef.current) { drawRef.current.drawings = r.drawings; drawRef.current.update(); } } catch {}
  }
  const saveDrawings = () => void put(`/drawings/${encodeURIComponent(drawKey)}`, { drawings: drawRef.current?.drawings ?? [] }).catch(() => {});

  /** Paper position levels, active alerts (price lines) and fill markers for this instrument. */
  async function refreshOverlays() {
    const main = mainRef.current;
    if (!main) return;
    const { id, tf } = S.current;
    for (const l of linesRef.current) main.removePriceLine(l);
    linesRef.current = [];
    try {
      const [pos, alerts, fills] = await Promise.all([api('/paper/positions?limit=50'), api('/alerts'), api('/paper/fills?limit=300')]);
      if (mainRef.current !== main) return;
      for (const p of pos.open.filter((p: any) => p.instrument === id)) {
        linesRef.current.push(main.createPriceLine({ price: p.entry_price, color: COL.blue, lineWidth: 1, lineStyle: 0, title: `ENTRY ${p.strategy.split('@')[0]}` }));
        linesRef.current.push(main.createPriceLine({ price: stopNow(p), color: COL.dn, lineWidth: 1, lineStyle: 2, title: 'STOP' }));
        linesRef.current.push(main.createPriceLine({ price: p.take_profit, color: COL.up, lineWidth: 1, lineStyle: 2, title: 'TARGET' }));
      }
      for (const a of alerts.alerts.filter((a: any) => a.instrument === id && a.status === 'active')) linesRef.current.push(main.createPriceLine({ price: a.price, color: COL.amber, lineWidth: 1, lineStyle: 1, title: `ALERT ${a.cond}` }));
      const step = (TF_SEC[tf] ?? 60) * 1000;
      const first = dataRef.current[0]?.t ?? Infinity;
      const mk = fills.items.filter((f: any) => f.instrument === id && f.ts >= first).map((f: any) => ({
        time: ts(Math.floor(f.ts / step) * step), position: f.side === 'buy' ? 'belowBar' : 'aboveBar', color: f.side === 'buy' ? COL.blue : COL.amber,
        shape: f.side === 'buy' ? 'arrowUp' : 'arrowDown', text: `${f.side === 'buy' ? 'B' : 'S'} ${px(f.price)}`,
      })).sort((a: any, b: any) => a.time - b.time);
      markersRef.current?.setMarkers(TF_SEC[tf] >= 60 ? mk : []);
    } catch { /* overlays are optional */ }
  }

  // ---- drawing / alert interaction
  function onClickChart(e: React.MouseEvent) {
    if (!tool || !chartRef.current || !mainRef.current || !drawRef.current) return;
    const rect = box.current!.getBoundingClientRect();
    const x = e.clientX - rect.left, y = e.clientY - rect.top;
    const price = mainRef.current.coordinateToPrice(y);
    const lg = chartRef.current.timeScale().coordinateToLogical(x);
    if (price === null || lg === null) return;
    const t = drawRef.current.timeOf(lg as number)!;
    const dp = drawRef.current;
    if (tool === 'alert') {
      const last = dataRef.current.at(-1)?.c ?? price;
      void post('/alerts', { instrument: id, cond: price >= last ? 'above' : 'below', price: +price.toPrecision(8) }).then(() => refreshOverlays());
      setTool(null);
      return;
    }
    if (tool === 'hline') { dp.drawings.push({ id: crypto.randomUUID(), type: 'hline', a: { t, p: price }, color: COL.amber }); dp.update(); saveDrawings(); return; }
    if (!pendingA.current) { pendingA.current = { t, p: price }; dp.preview = { id: 'preview', type: tool, a: { t, p: price }, b: { t, p: price }, color: '#ffd166' }; }
    else {
      dp.drawings.push({ id: crypto.randomUUID(), type: tool, a: pendingA.current, b: { t, p: price }, color: tool === 'rect' ? COL.blue : tool === 'fib' ? COL.violet : '#ffd166' });
      pendingA.current = null; dp.preview = null; saveDrawings();
    }
    dp.update();
  }
  function onContext(e: React.MouseEvent) {
    e.preventDefault();
    const rect = box.current!.getBoundingClientRect();
    const price = mainRef.current?.coordinateToPrice(e.clientY - rect.top);
    if (price != null) setCtx({ x: e.clientX, y: e.clientY, price });
  }
  useEffect(() => { const h = () => setCtx(null); window.addEventListener('click', h); return () => window.removeEventListener('click', h); }, []);
  useEffect(() => {
    const k = (e: KeyboardEvent) => { if (e.key === 'Escape') { pendingA.current = null; if (drawRef.current) { drawRef.current.preview = null; drawRef.current.update(); } setTool(null); } };
    window.addEventListener('keydown', k); return () => window.removeEventListener('keydown', k);
  }, []);

  const last = dataRef.current.at(-1);
  const shown = hover ?? last;
  const prev = shown ? dataRef.current[dataRef.current.indexOf(shown) - 1] : undefined;
  const ch = shown && prev ? shown.c / prev.c - 1 : null;
  const tick = useStore((s) => s.tickers[id]);
  const stale = meta?.stale || (tick && Date.now() - tick.ts > 30_000);
  const toggle = (i: Ind) => setInds((s) => { const n = new Set(s); n.has(i) ? n.delete(i) : n.add(i); return n; });
  const gapCount = useMemo(() => dataRef.current.filter((c) => c.gap).length, [ver]);

  return (
    <div className="col grow" style={{ minHeight: 0, height: '100%' }}>
      <div className="chart-tb">
        <span className="amb" style={{ fontWeight: 700, marginRight: 4 }}>{sym(id)}</span>
        <span className="dim2" style={{ marginRight: 4 }}>{id.split(':')[0]}</span>
        {(compact ? COMPACT_TFS : TFS).map((t) => <button key={t} className={tf === t ? 'on' : ''} onClick={() => setTf(t)}>{t}</button>)}
        <span className="sep" />
        {(['candle', 'bar', 'heikin', 'line', 'area'] as ChartType[]).map((t) => <button key={t} className={type === t ? 'on' : ''} onClick={() => setType(t)}>{t === 'heikin' ? 'HA' : t}</button>)}
        <button className={logScale ? 'on' : ''} onClick={() => setLog(!logScale)}>log</button>
        {!compact && <><span className="sep" />{IND.map((i) => <button key={i} className={inds.has(i) ? 'on' : ''} onClick={() => toggle(i)}>{i}</button>)}</>}
        <span className="sep" />
        {(['hline', 'trend', 'ray', 'rect', 'fib'] as DrawType[]).map((d) => <button key={d} className={tool === d ? 'on' : ''} title={`Draw ${d} (Esc cancels)`} onClick={() => setTool(tool === d ? null : d)}>{d}</button>)}
        <button className={tool === 'alert' ? 'on' : ''} title="Click on the chart to set a server-side price alert" onClick={() => setTool(tool === 'alert' ? null : 'alert')}>⏰alert</button>
        <button title="Remove last drawing" onClick={() => { drawRef.current?.drawings.pop(); drawRef.current?.update(); saveDrawings(); }}>undo</button>
        <button title="Clear all drawings for this instrument" onClick={() => { if (drawRef.current && confirm('Clear all drawings on this instrument?')) { drawRef.current.drawings = []; drawRef.current.update(); saveDrawings(); } }}>clear</button>
      </div>
      <div className="chart-wrap" onClick={onClickChart} onContextMenu={onContext} style={{ cursor: tool ? 'crosshair' : 'default' }}>
        <div className="chart-legend">
          <div>
            {shown ? <>O <span className={cls(ch)}>{px(shown.o)}</span> H <span className={cls(ch)}>{px(shown.h)}</span> L <span className={cls(ch)}>{px(shown.l)}</span> C <span className={cls(ch)}>{px(shown.c)}</span> <span className={cls(ch)}>{pct(ch)}</span> V {shown.v.toFixed(shown.v > 100 ? 0 : 3)}{shown.complete === false ? <span className="dim2"> · forming</span> : null}{shown.gap ? <span className="warn"> · GAP</span> : null}</> : <span className="dim2">{err ? '' : 'loading…'}</span>}
          </div>
          {meta && <div className="src">SRC: {meta.source}{meta.coverageFrom ? ` · coverage from ${new Date(meta.coverageFrom).toISOString().slice(0, 16)}Z` : ''} · as of {ago(meta.asOf)} ago{gapCount ? ` · ${gapCount} gap-flagged bar(s)` : ''}</div>}
          {meta?.notes?.length ? <div className="src" style={{ pointerEvents: 'auto', cursor: 'help', width: 'fit-content' }} title={meta.notes.join('\n')}>ⓘ {meta.notes.length} data note{meta.notes.length > 1 ? 's' : ''} (hover)</div> : null}
          {err && <div className="dn">Data unavailable: {err}</div>}
        </div>
        {stale && <div className="chart-badge"><span className="b stale">STALE</span></div>}
        <div ref={box} style={{ position: 'absolute', inset: 0 }} />
      </div>
      {ctx && (
        <div className="ctx" style={{ left: ctx.x, top: ctx.y }}>
          <div onClick={() => void post('/alerts', { instrument: id, cond: 'above', price: +ctx.price.toPrecision(8) }).then(refreshOverlays)}>Alert if ≥ {px(ctx.price)}</div>
          <div onClick={() => void post('/alerts', { instrument: id, cond: 'below', price: +ctx.price.toPrecision(8) }).then(refreshOverlays)}>Alert if ≤ {px(ctx.price)}</div>
          <div onClick={() => { drawRef.current?.drawings.push({ id: crypto.randomUUID(), type: 'hline', a: { t: 0, p: ctx.price }, color: COL.amber }); drawRef.current?.update(); saveDrawings(); }}>Horizontal line @ {px(ctx.price)}</div>
          <div onClick={() => void api('/alerts').then((r) => Promise.all(r.alerts.filter((a: any) => a.instrument === id && a.status === 'active').map((a: any) => del(`/alerts/${a.id}`)))).then(refreshOverlays)}>Cancel all alerts on {sym(id)}</div>
        </div>
      )}
    </div>
  );
}
