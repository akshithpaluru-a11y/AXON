// Interpretable rule-based regime classification (baseline). Dimensions are independent and may co-occur.
// Causal: uses only closed bars up to the as-of time. Hysteresis: a label must persist for `dwell`
// consecutive evaluations before the published regime flips.
import type { Features } from './features';

export type TrendState = 'trending_up' | 'trending_down' | 'range' | 'unknown';
export type VolState = 'elevated' | 'normal' | 'low' | 'unknown';
export type LiqState = 'normal' | 'thin' | 'unknown';

export interface Regime {
  asset: string; asOf: number;
  trend: TrendState; vol: VolState; liquidity: LiqState;
  forcedLiquidations: boolean;
  confidence: number;               // 0..1, coverage-based (not a probability of anything)
  contributors: Record<string, number>;
  method: string;
}

export const REGIME_METHOD = 'rules-v1: trend=ADX(14,1h)>22 & EMA50(1h) slope sign; vol=rv24h vs rv1h ratio; liquidity=spread/depth thresholds';

export function classify(f: Features, liqUsd15m = 0): Omit<Regime, 'asOf'> & { asOf: number } {
  const ok = (x: number | null | undefined) => x !== null && x !== undefined && Number.isFinite(x);
  let trend: TrendState = 'unknown';
  if (ok(f.adx1h) && ok(f.emaSlope1h)) {
    if (f.adx1h > 22 && f.emaSlope1h > 0.002) trend = 'trending_up';
    else if (f.adx1h > 22 && f.emaSlope1h < -0.002) trend = 'trending_down';
    else trend = 'range';
  }
  let vol: VolState = 'unknown';
  if (ok(f.rv1h) && ok(f.rv24h) && f.rv24h > 0) {
    const r = f.rv1h / f.rv24h;
    vol = r > 1.6 ? 'elevated' : r < 0.6 ? 'low' : 'normal';
  }
  let liquidity: LiqState = 'unknown';
  if (ok(f.spreadBps) && ok(f.depth50Usd)) liquidity = f.spreadBps! > 15 || f.depth50Usd! < 50_000 ? 'thin' : 'normal';
  const known = [trend, vol, liquidity].filter((x) => x !== 'unknown').length;
  return {
    asset: f.asset, asOf: f.asOf, trend, vol, liquidity,
    forcedLiquidations: liqUsd15m > 1_000_000,
    confidence: (known / 3) * (f.quality === 'ok' ? 1 : f.quality === 'degraded' ? 0.7 : 0.3),
    contributors: { adx1h: f.adx1h, emaSlope1h: f.emaSlope1h, rv1h: f.rv1h, rv24h: f.rv24h, spreadBps: f.spreadBps ?? NaN, depth50Usd: f.depth50Usd ?? NaN, liqUsd15m },
    method: REGIME_METHOD,
  };
}

/** Hysteresis wrapper: published labels change only after `dwell` consecutive identical raw labels. */
export class RegimeTracker {
  private pending = new Map<string, { label: string; count: number }>();
  published = new Map<string, Regime>();
  history: { ts: number; asset: string; from: string; to: string }[] = [];
  constructor(private dwell = 3) {}
  update(r: Regime): Regime {
    const label = `${r.trend}|${r.vol}|${r.liquidity}`;
    const pub = this.published.get(r.asset);
    if (!pub) { this.published.set(r.asset, r); return r; }
    const pubLabel = `${pub.trend}|${pub.vol}|${pub.liquidity}`;
    if (label === pubLabel) { this.pending.delete(r.asset); const next = { ...r }; this.published.set(r.asset, next); return next; }
    const p = this.pending.get(r.asset);
    const count = p && p.label === label ? p.count + 1 : 1;
    this.pending.set(r.asset, { label, count });
    if (count >= this.dwell) {
      this.history.push({ ts: r.asOf, asset: r.asset, from: pubLabel, to: label });
      if (this.history.length > 2000) this.history.shift();
      this.published.set(r.asset, r);
      this.pending.delete(r.asset);
      return r;
    }
    return { ...pub, asOf: r.asOf, forcedLiquidations: r.forcedLiquidations };
  }
}
export const regimes = new RegimeTracker(3);
