// Chart drawings as a lightweight-charts series primitive. Anchors are stored in (UTC time, price) so they
// survive timeframe changes and reloads; persisted server-side per instrument.
import type { IChartApi, ISeriesApi, ISeriesPrimitive, SeriesAttachedParameter, Time, Logical, IPrimitivePaneView, IPrimitivePaneRenderer } from 'lightweight-charts';

export type DrawType = 'hline' | 'trend' | 'rect' | 'ray' | 'fib';
export interface Pt { t: number; p: number }          // t = unix seconds
export interface Drawing { id: string; type: DrawType; a: Pt; b?: Pt; color: string; label?: string }

const FIB = [0, 0.236, 0.382, 0.5, 0.618, 0.786, 1];

export class DrawingsPrimitive implements ISeriesPrimitive<Time> {
  drawings: Drawing[] = [];
  preview: Drawing | null = null;
  private chart: IChartApi | null = null;
  private series: ISeriesApi<any> | null = null;
  private request: (() => void) | null = null;
  constructor(private times: () => number[], private stepSec: () => number) {}

  attached(p: SeriesAttachedParameter<Time>) { this.chart = p.chart as IChartApi; this.series = p.series as ISeriesApi<any>; this.request = p.requestUpdate; }
  detached() { this.chart = null; this.series = null; this.request = null; }
  update() { this.request?.(); }
  updateAllViews() {}

  /** time (sec) -> fractional logical index, extrapolating beyond the data using the bar step. */
  logicalOf(t: number): number | null {
    const ts = this.times();
    if (!ts.length) return null;
    if (t <= ts[0]) return (t - ts[0]) / this.stepSec();
    if (t >= ts[ts.length - 1]) return ts.length - 1 + (t - ts[ts.length - 1]) / this.stepSec();
    let lo = 0, hi = ts.length - 1;
    while (hi - lo > 1) { const m = (lo + hi) >> 1; if (ts[m] <= t) lo = m; else hi = m; }
    return lo + (t - ts[lo]) / (ts[hi] - ts[lo] || 1);
  }
  timeOf(logical: number): number | null {
    const ts = this.times();
    if (!ts.length) return null;
    const i = Math.floor(logical);
    if (i < 0) return ts[0] + logical * this.stepSec();
    if (i >= ts.length - 1) return ts[ts.length - 1] + (logical - (ts.length - 1)) * this.stepSec();
    return ts[i] + (logical - i) * (ts[i + 1] - ts[i]);
  }
  private xy(pt: Pt): [number, number] | null {
    if (!this.chart || !this.series) return null;
    const lg = this.logicalOf(pt.t);
    const x = lg === null ? null : this.chart.timeScale().logicalToCoordinate(lg as Logical);
    const y = this.series.priceToCoordinate(pt.p);
    return x === null || y === null ? null : [x, y];
  }

  paneViews(): readonly IPrimitivePaneView[] {
    const self = this;
    const renderer: IPrimitivePaneRenderer = {
      draw(target) {
        target.useMediaCoordinateSpace(({ context: ctx, mediaSize }) => {
          const all = self.preview ? [...self.drawings, self.preview] : self.drawings;
          for (const d of all) {
            ctx.strokeStyle = d.color; ctx.fillStyle = d.color; ctx.lineWidth = 1.25; ctx.setLineDash(d === self.preview ? [4, 3] : []);
            ctx.font = '10px ui-monospace, Menlo, monospace';
            if (d.type === 'hline') {
              const y = self.series?.priceToCoordinate(d.a.p);
              if (y == null) continue;
              ctx.beginPath(); ctx.moveTo(0, y); ctx.lineTo(mediaSize.width, y); ctx.stroke();
              ctx.fillText(`${d.label ?? ''} ${d.a.p.toPrecision(7)}`, 6, y - 3);
              continue;
            }
            const A = self.xy(d.a), B = d.b ? self.xy(d.b) : null;
            if (!A || !B) continue;
            if (d.type === 'trend' || d.type === 'ray') {
              let [x2, y2] = B;
              if (d.type === 'ray' && B[0] !== A[0]) { const k = (B[1] - A[1]) / (B[0] - A[0]); x2 = B[0] > A[0] ? mediaSize.width : 0; y2 = A[1] + k * (x2 - A[0]); }
              ctx.beginPath(); ctx.moveTo(A[0], A[1]); ctx.lineTo(x2, y2); ctx.stroke();
            } else if (d.type === 'rect') {
              ctx.globalAlpha = 0.12; ctx.fillRect(Math.min(A[0], B[0]), Math.min(A[1], B[1]), Math.abs(B[0] - A[0]), Math.abs(B[1] - A[1]));
              ctx.globalAlpha = 1; ctx.strokeRect(Math.min(A[0], B[0]), Math.min(A[1], B[1]), Math.abs(B[0] - A[0]), Math.abs(B[1] - A[1]));
            } else if (d.type === 'fib') {
              const x0 = Math.min(A[0], B[0]), x1 = Math.max(A[0], B[0], mediaSize.width * 0.98);
              for (const f of FIB) {
                const price = d.a.p + (d.b!.p - d.a.p) * f;
                const y = self.series?.priceToCoordinate(price);
                if (y == null) continue;
                ctx.globalAlpha = f === 0 || f === 1 ? 1 : 0.7;
                ctx.beginPath(); ctx.moveTo(x0, y); ctx.lineTo(x1, y); ctx.stroke();
                ctx.fillText(`${(f * 100).toFixed(1)}%  ${price.toPrecision(7)}`, x0 + 4, y - 2);
              }
              ctx.globalAlpha = 1;
            }
          }
          ctx.setLineDash([]);
        });
      },
    };
    return [{ renderer: () => renderer, zOrder: () => 'top' }];
  }
}
