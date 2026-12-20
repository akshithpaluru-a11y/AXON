// Bloomberg-style normalized performance: each asset's % change from the start of the window on one axis.
// BTC is drawn as a baseline (green fill above 0, red below); a lower pane shows the ETH−BTC spread the same way.
// Data: Coinbase official closed bars from /sparks; nothing is interpolated.
import { useEffect, useMemo, useRef, useState } from 'react';
import { createChart, BaselineSeries, LineSeries, type IChartApi, type UTCTimestamp } from 'lightweight-charts';
import { usePoll, useStore } from '../lib/store';
import { pct, cls, sym } from '../lib/fmt';

const WIN = { '24H': { tf: '15m', n: 96 }, '3D': { tf: '1h', n: 72 }, '7D': { tf: '1h', n: 168 } } as const;
const LINES: [string, string][] = [['ETH', '#b18cff'], ['SOL', '#e4eaf1']];

export function NormChart() {
  const [win, setWin] = useState<keyof typeof WIN>(() => (localStorage.getItem('axon.normwin') as any) ?? '24H');
  const { data } = usePoll<any>(`/sparks?tf=${WIN[win].tf}&n=${WIN[win].n}`, 60_000, [win]);
  const selAsset = sym(useStore((s) => s.selected)).replace(/[-/]?USD$/, '');
  const el = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  const series = useMemo(() => {
    if (!data?.series?.BTC?.length) return null;
    const base = data.series.BTC as { t: number; c: number }[];
    const norm = (id: string) => {
      const m = new Map<number, number>((data.series[id] ?? []).map((p: any) => [p.t, p.c]));
      const t0 = base.find((p) => m.has(p.t))?.t;
      if (t0 === undefined) return [];
      const c0 = m.get(t0)!;
      return base.filter((p) => p.t >= t0 && m.has(p.t)).map((p) => ({ t: p.t, v: m.get(p.t)! / c0 - 1 }));
    };
    const ids = ['BTC', ...LINES.map((l) => l[0]), ...(selAsset && !['BTC', 'ETH', 'SOL'].includes(selAsset) && data.series[selAsset] ? [selAsset] : [])];
    return Object.fromEntries(ids.map((id) => [id, norm(id)])) as Record<string, { t: number; v: number }[]>;
  }, [data, selAsset]);

  useEffect(() => {
    chart.current = createChart(el.current!, {
      autoSize: true,
      layout: { background: { color: '#020304' }, textColor: '#8e9aa9', attributionLogo: false, fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 10, panes: { separatorColor: '#16202b', enableResize: false } },
      grid: { vertLines: { color: '#0b1118' }, horzLines: { color: '#0b1118' } },
      rightPriceScale: { borderColor: '#16202b' }, timeScale: { borderColor: '#16202b', timeVisible: true },
      localization: { priceFormatter: (p: number) => `${(p * 100).toFixed(2)}%` },
      crosshair: { horzLine: { color: '#8e9aa955', labelBackgroundColor: '#263040' }, vertLine: { color: '#8e9aa955', labelBackgroundColor: '#263040' } },
    });
    return () => { chart.current?.remove(); chart.current = null; };
  }, []);

  useEffect(() => {
    const c = chart.current;
    if (!c || !series) return;
    const made: any[] = [];
    const pts = (a: { t: number; v: number }[]) => a.map((p) => ({ time: Math.floor(p.t / 1000) as UTCTimestamp, value: p.v }));
    const b = c.addSeries(BaselineSeries, { baseValue: { type: 'price', price: 0 }, topLineColor: '#19d68e', topFillColor1: 'rgba(19,224,138,.42)', topFillColor2: 'rgba(19,224,138,.04)',
      bottomLineColor: '#ff4d61', bottomFillColor1: 'rgba(255,61,85,.04)', bottomFillColor2: 'rgba(255,61,85,.42)', lineWidth: 2, priceLineVisible: false });
    b.setData(pts(series.BTC)); made.push(b);
    for (const [id, col] of [...LINES, ...Object.keys(series).filter((k) => !['BTC', 'ETH', 'SOL'].includes(k)).map((k) => [k, '#22d3ee'] as [string, string])]) {
      if (!series[id]?.length) continue;
      const l = c.addSeries(LineSeries, { color: col, lineWidth: 1, priceLineVisible: false, crosshairMarkerVisible: false }); l.setData(pts(series[id])); made.push(l);
    }
    const eth = new Map(series.ETH?.map((p) => [p.t, p.v]) ?? []);
    const spread = series.BTC.filter((p) => eth.has(p.t)).map((p) => ({ t: p.t, v: eth.get(p.t)! - p.v }));
    if (spread.length) {
      const s = c.addSeries(BaselineSeries, { baseValue: { type: 'price', price: 0 }, topLineColor: '#19d68e', topFillColor1: 'rgba(25,214,142,.40)', topFillColor2: 'rgba(25,214,142,.04)',
        bottomLineColor: '#ff4d61', bottomFillColor1: 'rgba(255,61,85,.05)', bottomFillColor2: 'rgba(255,61,85,.45)', lineWidth: 1, priceLineVisible: false }, 1);
      s.setData(pts(spread)); made.push(s);
      c.panes()[1]?.setStretchFactor(0.42);
    }
    c.timeScale().fitContent();
    return () => { for (const m of made) { try { c.removeSeries(m); } catch {} } while (c.panes().length > 1) c.removePane(c.panes().length - 1); };
  }, [series]);

  const last = (id: string) => series?.[id]?.at(-1)?.v;
  const sp = ((last('ETH') ?? NaN) - (last('BTC') ?? NaN));
  return (
    <div className="panel" style={{ height: '100%' }}>
      <div className="ph"><span className="ttl">Normalized performance</span><div className="sp">
        <span className="seg">{(Object.keys(WIN) as (keyof typeof WIN)[]).map((w) => <button key={w} className={win === w ? 'on' : ''} onClick={() => { setWin(w); localStorage.setItem('axon.normwin', w); }}>{w}</button>)}</span>
      </div></div>
      <div style={{ position: 'relative', flex: 1, minHeight: 0 }}>
        <div style={{ position: 'absolute', left: 8, top: 4, zIndex: 3, pointerEvents: 'none', fontSize: 10.5, lineHeight: 1.5 }}>
          <span className="legend-chip"><i style={{ background: '#19d68e' }} />BTC <b className={cls(last('BTC'))}>{pct(last('BTC'))}</b></span>
          {LINES.map(([id, col]) => <span key={id} className="legend-chip"><i style={{ background: col }} />{id} <b className={cls(last(id))}>{pct(last(id))}</b></span>)}
          {series && Object.keys(series).filter((k) => !['BTC', 'ETH', 'SOL'].includes(k)).map((k) => <span key={k} className="legend-chip"><i style={{ background: '#22d3ee' }} />{k} <b className={cls(last(k))}>{pct(last(k))}</b></span>)}
        </div>
        <div style={{ position: 'absolute', left: 8, bottom: 26, zIndex: 3, pointerEvents: 'none', fontSize: 10 }} className="dim">ETH − BTC spread <b className={cls(sp)}>{pct(sp)}</b></div>
        {!series && <div className="empty">loading Coinbase bars…</div>}
        <div ref={el} style={{ position: 'absolute', inset: 0 }} />
      </div>
    </div>
  );
}
