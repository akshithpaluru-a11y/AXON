// Market scanner: deterministic anomaly detection over feature snapshots. Findings are observations with
// explicit thresholds, deduplicated with a per-(asset, kind) cooldown.
import type { Features } from './features';
import { now } from '../core/util';

export interface ScanFinding {
  asset: string; kind: string; severity: 'info' | 'notice' | 'warn';
  title: string; detail: string; value: number; threshold: number; ts: number;
}

export const SCAN_RULES_VERSION = 'scanner-v1';
const cooldownMs = 15 * 60_000;
const lastFired = new Map<string, number>();

export function scan(f: Features): ScanFinding[] {
  const out: ScanFinding[] = [];
  const t = now();
  const add = (kind: string, sev: ScanFinding['severity'], title: string, detail: string, value: number, threshold: number) => {
    const k = `${f.asset}|${kind}`;
    if (t - (lastFired.get(k) ?? 0) < cooldownMs) return;
    lastFired.set(k, t);
    out.push({ asset: f.asset, kind, severity: sev, title, detail, value, threshold, ts: t });
  };
  const pct = (x: number) => `${(x * 100).toFixed(2)}%`;
  if (f.quality === 'insufficient') return out;
  if (f.volZ5m > 3) add('unusual_volume', f.volZ5m > 5 ? 'warn' : 'notice', `${f.asset} unusual 5m volume (z=${f.volZ5m.toFixed(1)})`, 'Last closed 5m bar volume vs prior 48 bars.', f.volZ5m, 3);
  if (Number.isFinite(f.ret5m) && Number.isFinite(f.atrPct5m) && Math.abs(f.ret5m) > 3 * f.atrPct5m)
    add('sudden_move', 'warn', `${f.asset} ${f.ret5m > 0 ? 'up' : 'down'} ${pct(f.ret5m)} in 5m`, `Move exceeds 3x ATR(14) on 5m (${pct(f.atrPct5m)}).`, f.ret5m, 3 * f.atrPct5m);
  if (f.atrExpansion > 1.8) add('vol_expansion', 'notice', `${f.asset} volatility expansion (ATR ${f.atrExpansion.toFixed(2)}x)`, 'ATR(14) on 5m vs its 48-bar average.', f.atrExpansion, 1.8);
  if (f.price && Number.isFinite(f.high24h) && f.price > f.high24h) add('breakout_up', 'notice', `${f.asset} trading above 24h high ${f.high24h}`, 'Live price vs highest closed 1h bar high of last 24h.', f.price, f.high24h);
  if (f.price && Number.isFinite(f.low24h) && f.price < f.low24h) add('breakdown', 'notice', `${f.asset} trading below 24h low ${f.low24h}`, 'Live price vs lowest closed 1h bar low of last 24h.', f.price, f.low24h);
  for (const [v, d] of Object.entries(f.venueDevBps)) if (Math.abs(d) > 25) add(`xven_${v}`, 'notice', `${f.asset} ${v} deviates ${d.toFixed(1)} bps from venue median`, 'USD spot, fresh venues only. Not an executable arbitrage (fees, transfer and inventory constraints apply).', d, 25);
  if (f.fundingAnnualized !== null && Math.abs(f.fundingAnnualized) > 0.5) add('funding', 'notice', `${f.asset} perp funding ${(f.fundingAnnualized * 100).toFixed(0)}% annualized`, 'Kraken Futures relative hourly funding x 8760. Annualization is a convention, not a yield.', f.fundingAnnualized, 0.5);
  if (f.oiChange1h !== null && Math.abs(f.oiChange1h) > 0.05) add('oi_change', 'notice', `${f.asset} perp OI ${f.oiChange1h > 0 ? '+' : ''}${pct(f.oiChange1h)} in 1h`, 'Kraken Futures open interest in contracts (not notional).', f.oiChange1h, 0.05);
  if (f.spreadBps !== null && f.spreadBps > 20) add('wide_spread', 'notice', `${f.asset} spread ${f.spreadBps.toFixed(1)} bps on Coinbase`, 'Liquidity deterioration.', f.spreadBps, 20);
  return out;
}
