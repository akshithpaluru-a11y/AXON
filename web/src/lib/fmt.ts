// Display formatting. Missing values render as an em dash, never as zero.
export const dash = '—';
export const ok = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

export function px(x: number | null | undefined, ref?: number) {
  if (!ok(x)) return dash;
  const r = Math.abs(ref ?? x);
  const d = r >= 1000 ? 2 : r >= 10 ? 3 : r >= 1 ? 4 : r >= 0.01 ? 5 : 7;
  return x.toLocaleString('en-US', { minimumFractionDigits: d, maximumFractionDigits: d });
}
export const pct = (x: number | null | undefined, d = 2, sign = true) => (ok(x) ? `${sign && x > 0 ? '+' : ''}${(x * 100).toFixed(d)}%` : dash);
export const bps = (x: number | null | undefined, d = 1) => (ok(x) ? `${x.toFixed(d)} bp` : dash);
export function usd(x: number | null | undefined, d = 2) {
  if (!ok(x)) return dash;
  const a = Math.abs(x), s = x < 0 ? '-' : '';
  if (a >= 1e12) return `${s}$${(a / 1e12).toFixed(d)}T`;
  if (a >= 1e9) return `${s}$${(a / 1e9).toFixed(d)}B`;
  if (a >= 1e6) return `${s}$${(a / 1e6).toFixed(d)}M`;
  if (a >= 1e3) return `${s}$${(a / 1e3).toFixed(d)}K`;
  return `${s}$${a.toFixed(d)}`;
}
/** The stop in force on an open position: once its timer locks in profit the raised stop counts, not the one it started with. */
export const stopNow = (p: { stop: number; meta?: any }): number => p.meta?.lockStop ?? p.stop;
export const num = (x: number | null | undefined, d = 2) => (ok(x) ? x.toLocaleString('en-US', { maximumFractionDigits: d, minimumFractionDigits: d }) : dash);
/** Quantity: 4 significant digits below 1, always in plain decimals (never 2.000e-7). */
export const qty = (x: number | null | undefined) => (ok(x) ? (Math.abs(x) >= 1000 ? x.toFixed(0) : Math.abs(x) >= 1 ? x.toFixed(3) : x === 0 ? '0' : x.toFixed(Math.min(12, 3 - Math.floor(Math.log10(Math.abs(x)))))) : dash);
export const tUtc = (ms: number | null | undefined, sec = true) => (ok(ms) ? new Date(ms).toISOString().slice(11, sec ? 19 : 16) : dash);
export const dUtc = (ms: number | null | undefined) => (ok(ms) ? new Date(ms).toISOString().slice(0, 16).replace('T', ' ') : dash);
export function ago(ms: number | null | undefined) {
  if (!ok(ms) || ms <= 0) return dash; // 0 = never happened, not 1970
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if (s < 60) return `${s.toFixed(0)}s`;
  if (s < 3600) return `${(s / 60).toFixed(0)}m`;
  if (s < 86400) return `${(s / 3600).toFixed(1)}h`;
  return `${(s / 86400).toFixed(1)}d`;
}
export const cls = (x: number | null | undefined) => (!ok(x) || x === 0 ? '' : x > 0 ? 'up' : 'dn');
export const sym = (id: string) => id.split(':')[1] ?? id;
export const venueOf = (id: string) => id.split(':')[0];

/** Compact quantity for dense cells (footprint): at most ~5 chars, exact value belongs in the tooltip. */
export const cq = (x: number | null | undefined) => {
  if (!ok(x)) return dash;
  const a = Math.abs(x);
  if (a === 0) return '0';
  if (a < 0.001) return '<.001';
  if (a < 1) return x.toFixed(3).replace(/^(-?)0\./, '$1.');
  if (a < 10) return x.toFixed(2);
  if (a < 100) return x.toFixed(1);
  if (a < 10_000) return x.toFixed(0);
  return `${(x / 1000).toFixed(0)}k`;
};

/** Heat cell as a magnitude bar: a tinted fill grows from the right edge with the size of the move (full at `sat`), over
 *  a faint wash, with a solid edge tick. A quiet day stays quiet and a big mover stands out; text stays green/red and
 *  turns white only on the largest moves. */
export function heat(r: number | null | undefined, sat = 0.05): { background?: string; color?: string; boxShadow?: string } {
  if (!ok(r) || r === 0) return {};
  const k = Math.max(-1, Math.min(1, r / sat)), m = Math.abs(k), rgb = k >= 0 ? '--upbg' : '--dnbg';
  const w = Math.max(8, Math.round(m * 100)), a = (0.16 + 0.3 * m).toFixed(3);
  return {
    background: `linear-gradient(to left, rgba(var(${rgb}),${a}) ${w}%, rgba(var(${rgb}),.05) ${w}%)`,
    color: m > 0.7 ? '#fff' : k >= 0 ? 'var(--up)' : 'var(--dn)',
    boxShadow: `inset -2px 0 0 rgba(var(${rgb}),${(0.45 + 0.55 * m).toFixed(2)})`,
  };
}

/** Labels for the two legs of a trade: BUY → SELL for a long, SHORT → COVER for a short (sell first, buy back). */
export const legs = (side?: string | null) => side === 'short'
  ? { in: 'SHORT', out: 'COVER', inCls: 'short', outCls: 'cover', did: 'SHORTED', closed: 'COVERED', why: 'WHY IT SHORTED' }
  : { in: 'BUY', out: 'SELL', inCls: 'buy', outCls: 'sell', did: 'BOUGHT', closed: 'SOLD', why: 'WHY IT BOUGHT' };
/** A fill's badge from its side and purpose: entry buy BUY, entry sell SHORT, exit sell SELL, exit buy COVER. */
export const fillLeg = (side: string, intent: string) => intent === 'entry'
  ? (side === 'sell' ? { t: 'SHORT', c: 'short' } : { t: 'BUY', c: 'buy' })
  : (side === 'buy' ? { t: 'COVER', c: 'cover' } : { t: 'SELL', c: 'sell' });
