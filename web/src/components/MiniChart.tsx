// Small time-series chart (line / histogram) for CVD, funding, OI, equity curves.
import { useEffect, useRef } from 'react';
import { createChart, LineSeries, HistogramSeries, AreaSeries, type IChartApi, type UTCTimestamp } from 'lightweight-charts';

const alpha = (hex: string, a: number) => { const n = parseInt(hex.slice(1), 16); return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`; };

export interface Series { name: string; type?: 'line' | 'hist' | 'area'; color?: string; data: { t: number; v: number }[]; scale?: 'left' | 'right' }

export function MiniChart({ series, height = '100%', percent = false, pctDigits = 4 }: { series: Series[]; height?: number | string; percent?: boolean; pctDigits?: number }) {
  const el = useRef<HTMLDivElement>(null);
  const chart = useRef<IChartApi | null>(null);
  useEffect(() => {
    chart.current = createChart(el.current!, {
      autoSize: true,
      layout: { background: { color: 'transparent' }, textColor: '#8e9aa9', attributionLogo: false, fontFamily: 'ui-monospace, Menlo, monospace', fontSize: 10 },
      grid: { vertLines: { color: '#0d0d0d' }, horzLines: { color: '#111' } },
      rightPriceScale: { borderColor: '#1d2630' }, leftPriceScale: { borderColor: '#1d2630', visible: series.some((s) => s.scale === 'left') },
      timeScale: { borderColor: '#1d2630', timeVisible: true, secondsVisible: true },
      localization: { priceFormatter: percent ? (p: number) => `${(p * 100).toFixed(pctDigits)}%` : undefined },
    });
    return () => { chart.current?.remove(); chart.current = null; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useEffect(() => {
    const c = chart.current;
    if (!c) return;
    const made: any[] = [];
    for (const s of series) {
      const opts = { color: s.color ?? '#ffb000', priceScaleId: s.scale ?? 'right', lastValueVisible: true, priceLineVisible: false };
      const x = s.type === 'hist' ? c.addSeries(HistogramSeries, opts) : s.type === 'area' ? c.addSeries(AreaSeries, { ...opts, lineColor: s.color ?? '#ffb000', topColor: alpha(s.color ?? '#ffb000', 0.22), bottomColor: alpha(s.color ?? '#ffb000', 0) }) : c.addSeries(LineSeries, { ...opts, lineWidth: 2 });
      const seen = new Set<number>();
      const pts = s.data.map((d) => ({ time: Math.floor(d.t / 1000) as UTCTimestamp, value: d.v, ...(s.type === 'hist' ? { color: d.v >= 0 ? 'rgba(31,209,138,.7)' : 'rgba(255,77,94,.7)' } : {}) }))
        .filter((p) => Number.isFinite(p.value) && !seen.has(p.time) && (seen.add(p.time), true)).sort((a, b) => a.time - b.time);
      x.setData(pts as any);
      made.push(x);
    }
    c.timeScale().fitContent();
    return () => { for (const m of made) { try { c.removeSeries(m); } catch {} } };
  }, [series]);
  return <div ref={el} style={{ height, width: '100%', minHeight: 80 }} />;
}
