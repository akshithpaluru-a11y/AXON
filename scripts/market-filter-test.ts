// Would a "market is falling" filter have helped the two live strategies (breakout_week, momentum_24h)?
// Replays both over the full 1h history of every traded coin with the exact live signal and exit code (as the
// deep-evidence check does), then asks, for each candidate filter, which trades it would have skipped.
// A filter is only useful if the trades it skips are worse than the ones it keeps, in BOTH halves of the history,
// and if it beats skipping the same share of trades at random.
//   bun scripts/market-filter-test.ts
import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Candle } from '../shared/types';
import { backtest, DEFAULT_BT, WINDOW, type BtConfig, type SignalCache } from '../server/trading/backtest';
import { strategyById } from '../server/trading/strategies';
import { HISTORY_COINS, loadHistory } from '../server/trading/history';
import { account, LIVE_CAPS } from './lib/account';

const H = 3_600_000;
const DB = join(import.meta.dir, '..', 'data', 'axon.db');
const RISK = 0.0025; // live risk per trade

function liveParams(id: string): Record<string, number> {
  const s = strategyById.get(id)!;
  if (!existsSync(DB)) return s.defaults;
  const db = new Database(DB, { readonly: true });
  const r = db.query('SELECT params FROM strategies WHERE id=?').get(id) as { params: string } | null;
  db.close();
  return r?.params ? { ...s.defaults, ...JSON.parse(r.params) } : s.defaults;
}

// ---- history -------------------------------------------------------------------------------------------------
const bars = new Map<string, Candle[]>();
for (const a of HISTORY_COINS) { const b = loadHistory(a, '1h'); if (b.length > 1000) bars.set(a, b); }
const BTC = [...bars.keys()].find((a) => /^BTC/i.test(a)) ?? 'BTC';

// ---- market state per hour, using only bars closed by then ---------------------------------------------------
// keyed by bar open time t; the value describes the market as of that bar's close (t + 1h).
type State = { above20: number; above50: number; n: number; btc50: boolean | null; med7: number };
const sma = (c: number[], n: number) => { const out = new Array<number>(c.length).fill(NaN); let s = 0; for (let i = 0; i < c.length; i++) { s += c[i]; if (i >= n) s -= c[i - n]; if (i >= n - 1) out[i] = s / n; } return out; };
const perHour = new Map<number, { a20: number; a50: number; n: number; r7: number[] }>();
const btcAbove50 = new Map<number, boolean>();
for (const [a, b] of bars) {
  const c = b.map((x) => x.c), s20 = sma(c, 20 * 24), s50 = sma(c, 50 * 24);
  for (let i = 0; i < b.length; i++) {
    if (Number.isNaN(s50[i]) || i < 7 * 24) continue;
    const e = perHour.get(b[i].t) ?? { a20: 0, a50: 0, n: 0, r7: [] };
    e.n++; if (c[i] > s20[i]) e.a20++; if (c[i] > s50[i]) e.a50++; e.r7.push(c[i] / c[i - 7 * 24] - 1);
    perHour.set(b[i].t, e);
    if (a === BTC) btcAbove50.set(b[i].t, c[i] > s50[i]);
  }
}
const state = (t: number): State | null => {
  const e = perHour.get(t);
  if (!e || e.n < 10) return null;
  const r = [...e.r7].sort((x, y) => x - y);
  return { above20: e.a20 / e.n, above50: e.a50 / e.n, n: e.n, btc50: btcAbove50.get(t) ?? null, med7: r[r.length >> 1] };
};

// ---- trades ----------------------------------------------------------------------------------------------------
type T = { id: string; asset: string; entryT: number; exitT: number; r: number; stopFrac: number; st: State; w?: number };
const trades: T[] = [];
const cfg: BtConfig = { ...DEFAULT_BT, riskPct: 0.005, maxPositionPct: 0.5 };
for (const id of ['breakout_week', 'momentum_24h']) {
  const s = strategyById.get(id)!, params = liveParams(id);
  let skipped = 0;
  for (const [asset, b] of bars) {
    if (!HISTORY_COINS.includes(asset)) continue;
    const sigs: SignalCache = new Array(b.length).fill(null);
    for (let i = s.minBars; i < b.length; i++) sigs[i] = s.evaluate(b.slice(Math.max(0, i + 1 - WINDOW), i + 1), params);
    for (const t of backtest(b, s, params, cfg, 0, b.length, sigs).trades) {
      if (t.reason === 'end_of_data' || !t.risk) continue;
      const st = state(t.entryT - H); // the signal bar: the last bar closed when the entry went in
      if (!st) { skipped++; continue; }
      trades.push({ id, asset, entryT: t.entryT, exitT: t.exitT, r: t.pnl / t.risk, stopFrac: t.risk / (t.entry * t.qty), st });
    }
  }
  console.error(`${id}: params ${JSON.stringify(params)}; ${skipped} early trades without 50 days of market history left out`);
}
trades.sort((a, b) => a.entryT - b.entryT);
const from = trades[0].entryT, to = trades.at(-1)!.entryT, mid = from + (to - from) / 2;

// ---- scoring ---------------------------------------------------------------------------------------------------
const avg = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);
const sum = (xs: number[]) => xs.reduce((s, x) => s + x, 0);
/** Worst peak-to-trough fall of the account, booking each trade at its exit at 0.25% risk, no position limits. */
function maxDD(ts: T[]): number {
  const ev = [...ts].sort((a, b) => a.exitT - b.exitT);
  let eq = 1, peak = 1, dd = 0;
  for (const t of ev) { eq *= 1 + RISK * (t.w ?? 1) * t.r; peak = Math.max(peak, eq); dd = Math.max(dd, 1 - eq / peak); }
  return dd;
}
const growth = (ts: T[]) => ts.reduce((e, t) => e * (1 + RISK * (t.w ?? 1) * t.r), 1) - 1;
const q = (t: number) => { const d = new Date(t); return `${d.getUTCFullYear()}Q${Math.floor(d.getUTCMonth() / 3) + 1}`; };
const quarters = [...new Set(trades.map((t) => q(t.entryT)))].sort();

function rng(seed: number) { let x = seed >>> 0 || 1; return () => ((x ^= x << 13, x ^= x >>> 17, x ^= x << 5) >>> 0) / 4294967296; }
/** Share of random filters (keeping the same number of trades) that end with a higher return than this filter. */
function randomBeat(keep: number, target: number, seeds = 500): number {
  let beat = 0;
  for (let k = 0; k < seeds; k++) {
    const r = rng(1000 + k), idx = trades.map((_, i) => i);
    for (let i = idx.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [idx[i], idx[j]] = [idx[j], idx[i]]; }
    const kept = idx.slice(0, keep).map((i) => trades[i]);
    if (growth(kept) > target) beat++;
  }
  return beat / seeds;
}

const FILTERS: { name: string; ok: (s: State) => boolean; half?: boolean }[] = [
  { name: 'none (live today)', ok: () => true },
  { name: 'BTC above 50-day avg', ok: (s) => s.btc50 !== false },
  { name: '>=30% coins above 20-day', ok: (s) => s.above20 >= 0.3 },
  { name: '>=40% coins above 20-day', ok: (s) => s.above20 >= 0.4 },
  { name: '>=50% coins above 20-day', ok: (s) => s.above20 >= 0.5 },
  { name: '>=30% coins above 50-day', ok: (s) => s.above50 >= 0.3 },
  { name: '>=40% coins above 50-day', ok: (s) => s.above50 >= 0.4 },
  { name: '>=50% coins above 50-day', ok: (s) => s.above50 >= 0.5 },
  { name: 'median coin up over 7 days', ok: (s) => s.med7 > 0 },
  { name: 'median coin > -5% over 7d', ok: (s) => s.med7 > -0.05 },
  { name: 'half size if BTC < 50-day', ok: (s) => s.btc50 !== false, half: true },
  { name: 'half size if <30% above 50d', ok: (s) => s.above50 >= 0.3, half: true },
];

const pct = (x: number) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
const rr = (x: number) => `${x >= 0 ? '+' : ''}${x.toFixed(3)}R`;
console.log(`${trades.length} trades, ${new Date(from).toISOString().slice(0, 10)} to ${new Date(to).toISOString().slice(0, 10)}, split at ${new Date(mid).toISOString().slice(0, 10)}`);
console.log('return and max DD here compound every trade in turn, with no limits: good for ranking filters, not an account return (see the capped tables below)');
console.log(['filter'.padEnd(28), 'kept', 'avgR kept', 'avgR skipped', '1st half', '2nd half', 'return', 'max DD', 'random beats'].join(' | '));
const rows: Record<string, unknown>[] = [];
for (const f of FILTERS) {
  const kept = f.half ? trades.map((t) => ({ ...t, w: f.ok(t.st) ? 1 : 0.5 })) : trades.filter((t) => f.ok(t.st));
  const skip = f.half ? [] : trades.filter((t) => !f.ok(t.st));
  const h1 = kept.filter((t) => t.entryT < mid), h2 = kept.filter((t) => t.entryT >= mid);
  const g = growth(kept);
  const rb = f.name.startsWith('none') || f.half ? NaN : randomBeat(kept.length, g);
  const byQ = Object.fromEntries(quarters.map((Q) => [Q, growth(kept.filter((t) => q(t.entryT) === Q))]));
  const byQn = Object.fromEntries(quarters.map((Q) => [Q, kept.filter((t) => q(t.entryT) === Q).length]));
  rows.push({ name: f.name, kept: kept.length, avgKept: avg(kept.map((t) => t.r)), avgSkip: avg(skip.map((t) => t.r)), skipped: skip.length,
    h1: avg(h1.map((t) => t.r)), h2: avg(h2.map((t) => t.r)), h1n: h1.length, h2n: h2.length, growth: g, dd: maxDD(kept), randomBeat: rb, byQ, byQn,
    byStrat: Object.fromEntries(['breakout_week', 'momentum_24h'].map((id) => [id, { n: kept.filter((t) => t.id === id).length, avgR: avg(kept.filter((t) => t.id === id).map((t) => t.r)) }])) });
  console.log([f.name.padEnd(28), String(kept.length).padStart(4), rr(avg(kept.map((t) => t.r))).padStart(9), (skip.length ? rr(avg(skip.map((t) => t.r))) : '-').padStart(12),
    rr(avg(h1.map((t) => t.r))).padStart(8), rr(avg(h2.map((t) => t.r))).padStart(8), pct(g).padStart(6), pct(-maxDD(kept)).padStart(6),
    Number.isNaN(rb) ? '-' : `${Math.round(rb * 100)}%`].join(' | '));
}
console.log('\nreturn by quarter (0.25% risk per trade, no position limits; trades in brackets)');
console.log(['filter'.padEnd(28), ...quarters.map((Q) => Q.padStart(13))].join(' '));
for (const r of rows as { name: string; byQ: Record<string, number>; byQn: Record<string, number> }[]) {
  console.log([r.name.padEnd(28), ...quarters.map((Q) => `${pct(r.byQ[Q])} (${r.byQn[Q]})`.padStart(13))].join(' '));
}
console.log('\nby strategy (trades, avg R)');
for (const r of rows as { name: string; byStrat: Record<string, { n: number; avgR: number }> }[]) {
  console.log(r.name.padEnd(28), Object.entries(r.byStrat).map(([k, v]) => `${k} ${v.n} ${rr(v.avgR)}`).join('   '));
}
// when each filter's worst drawdown happened
console.log('\nworst drawdown window (peak -> bottom -> recovered)');
const day = (t: number) => new Date(t).toISOString().slice(0, 10);
for (const f of FILTERS) {
  const ts = (f.half ? trades.map((t) => ({ ...t, w: f.ok(t.st) ? 1 : 0.5 })) : trades.filter((t) => f.ok(t.st))).sort((x, y) => x.exitT - y.exitT);
  let eq = 1, peak = 1, peakT = ts[0].exitT, dd = 0, from = 0, low = 0, rec = 0;
  for (const t of ts) {
    eq *= 1 + RISK * (t.w ?? 1) * t.r;
    if (eq >= peak) { if (dd > 0 && !rec && from) rec = t.exitT; peak = eq; peakT = t.exitT; }
    else if (1 - eq / peak > dd) { dd = 1 - eq / peak; from = peakT; low = t.exitT; rec = 0; }
  }
  console.log(f.name.padEnd(28), pct(-dd).padStart(6), day(from), '->', day(low), '->', rec ? day(rec) : 'not yet');
}
// what an account with the live limits would have made (20 open; 12 same-side in coins moving together, which in a
// falling market is nearly all of them, so 12 is the realistic ceiling for long-only)
for (const open of [20, 12]) {
  console.log(`\nthe account with the live limits and at most ${open} open: trades, return, range over tie orders, max DD, then return by the quarter trades closed in`);
  for (const f of FILTERS) {
    const a = account(f.half ? trades.map((t) => ({ ...t, w: f.ok(t.st) ? 1 : 0.5 })) : trades.filter((t) => f.ok(t.st)), { ...LIVE_CAPS, open }, q);
    console.log(f.name.padEnd(28), String(a.n).padStart(4), pct(a.ret).padStart(7), `${pct(a.lo)} to ${pct(a.hi)}`.padStart(17), pct(-a.dd).padStart(7), '|',
      quarters.map((Q) => pct(a.by[Q] ?? 0).padStart(7)).join(' '));
  }
}
// today's market under each filter
const lastT = Math.max(...[...perHour.keys()]);
const now = state(lastT)!;
console.log(`\nmarket now (${new Date(lastT + H).toISOString().slice(0, 16)}Z): ${Math.round(now.above20 * 100)}% of coins above their 20-day avg, ${Math.round(now.above50 * 100)}% above 50-day, BTC above 50-day: ${now.btc50}, median 7-day move ${pct(now.med7)}`);
console.log('filters that would allow buying right now:', FILTERS.filter((f) => f.ok(now)).map((f) => f.name).join('; '));
await Bun.write(join(import.meta.dir, '..', 'data', 'market-filter-test.json'), JSON.stringify({ ts: Date.now(), trades: trades.length, from, to, mid, quarters, rows, now }, null, 1));
