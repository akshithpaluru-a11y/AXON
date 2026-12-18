// Would a different exit have helped the two live strategies (breakout_week, momentum_24h)? Both win about 38% of the
// time and earn their money on a few long runs, yet every trade sells at a fixed take-profit 4x its risk. This replays
// both over two years of 1h bars on every coin with the live entry rules (scripts/market-filter-test.ts did the same
// for the market filter) and swaps only the exit:
//   - today's exit (take-profit at 4R, hold time 48 bars, winners kept with a profit lock to 3x that)
//   - the same with a stricter fill: the take-profit needs price 0.1% beyond it, not just any trade above it
//   - no take-profit, a stop that trails the highest high since entry by 0.67R / 1R / 1.33R (about 2 / 3 / 4 hourly
//     ATRs, since the initial stop sits 3 ATRs away), with the same hold-time rule
//   - the 1R trail switched on only once the trade is 1R up
//   - half sold at 2R, the other half on the 1R trail
//   - added after the first run showed wider trails doing better: a 2R trail, and fixed targets at 3R, 6R and 8R
// Entries are exactly as in the backtester (buy limit at the signal close, filled only if the next bar trades below
// it). Stops, trailing stops and time exits pay the taker fee and slippage; take-profits fill at the target as maker.
// The trailing stop moves only at bar closes and never uses the fill bar's high (it may have come before the fill).
// Open longs on a perpetual pay funding: charged at 0.01% per 8 hours, a typical rate, in every exit alike.
// Judged as the filter was: average R in both halves of the history, then the account with the live caps (20 open, one
// per coin), with and without the 30% market filter that is live since Dec 16.
//   bun scripts/exit-test.ts            (--check: also confirm today's exit reproduces the backtester trade for trade)
import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Candle } from '../shared/types';
import { backtest, DEFAULT_BT, WINDOW, type SignalCache } from '../server/trading/backtest';
import { strategyById } from '../server/trading/strategies';
import { HISTORY_COINS, loadHistory } from '../server/trading/history';
import { EXEC, SLIPPAGE_BPS, TIME_EXIT } from '../server/trading/exec-config';
import { afterTimeStop } from '../shared/timeexit';

const H = 3_600_000;
const DB = join(import.meta.dir, '..', 'data', 'axon.db');
const RISK = 0.0025; // live risk per trade
const FUNDING_PER_H = 0.0001 / 8; // 0.01% per 8 hours on the position's notional
const CHECK = process.argv.includes('--check');

function liveParams(id: string): Record<string, number> {
  const s = strategyById.get(id)!;
  if (!existsSync(DB)) return s.defaults;
  const db = new Database(DB, { readonly: true });
  const r = db.query('SELECT params FROM strategies WHERE id=?').get(id) as { params: string } | null;
  db.close();
  return r?.params ? { ...s.defaults, ...JSON.parse(r.params) } : s.defaults;
}

// ---- exits ---------------------------------------------------------------------------------------------------------
type Leg = { frac: number; rr: number | null }; // rr: take-profit in R, or null for none
type Exit = { name: string; legs: Leg[]; through: number; trail: number | null; activateR: number };
const EXITS: Exit[] = [
  { name: 'today: target 4R', legs: [{ frac: 1, rr: null }], through: 0, trail: null, activateR: 0 }, // rr from the signal
  { name: 'target 4R, strict fill', legs: [{ frac: 1, rr: null }], through: 0.001, trail: null, activateR: 0 },
  { name: 'trail 0.67R (~2 ATR)', legs: [{ frac: 1, rr: Infinity }], through: 0, trail: 2 / 3, activateR: 0 },
  { name: 'trail 1R (~3 ATR)', legs: [{ frac: 1, rr: Infinity }], through: 0, trail: 1, activateR: 0 },
  { name: 'trail 1.33R (~4 ATR)', legs: [{ frac: 1, rr: Infinity }], through: 0, trail: 4 / 3, activateR: 0 },
  { name: 'trail 1R once 1R up', legs: [{ frac: 1, rr: Infinity }], through: 0, trail: 1, activateR: 1 },
  { name: 'half at 2R, half trail 1R', legs: [{ frac: 0.5, rr: 2 }, { frac: 0.5, rr: Infinity }], through: 0, trail: 1, activateR: 0 },
  // added after the first run: wider trails did better, so where does giving winners more room stop paying?
  { name: 'trail 2R (~6 ATR)', legs: [{ frac: 1, rr: Infinity }], through: 0, trail: 2, activateR: 0 },
  { name: 'target 3R', legs: [{ frac: 1, rr: 3 }], through: 0, trail: null, activateR: 0 },
  { name: 'target 6R', legs: [{ frac: 1, rr: 6 }], through: 0, trail: null, activateR: 0 },
  { name: 'target 8R', legs: [{ frac: 1, rr: 8 }], through: 0, trail: null, activateR: 0 },
];

const slip = SLIPPAGE_BPS / 1e4, maker = EXEC.makerFee, taker = EXEC.takerFee;
const te = TIME_EXIT;
const pad = te.pad ?? maker + taker + 2 * slip;
type Trade = { id: string; asset: string; entryT: number; exitT: number; r: number; reasons: string[] };

/** One coin, one strategy, one exit: the backtester's loop (limit entries, one position at a time) with the exit swapped. */
function run(id: string, asset: string, b: Candle[], minBars: number, sigs: SignalCache, x: Exit, funding: number): Trade[] {
  const out: Trade[] = [];
  type Pos = { entry: number; risk: number; stop: number; idx: number; maxBars: number; t: number; hh: number; locked: boolean;
    legs: { frac: number; target: number; r: number | null; t: number; why: string }[] };
  let pos: Pos | null = null;
  let pending: { limit: number; stop: number; target: number; maxBars: number; expires: number } | null = null;
  const fee = (exit: number, f: number) => exit * f; // per unit
  const legR = (p: Pos, exit: number, exitFee: number, t: number) =>
    (exit - p.entry - p.entry * maker - fee(exit, exitFee) - p.entry * funding * ((t - p.t) / H)) / p.risk;
  for (let i = minBars; i < b.length; i++) {
    const bar = b[i];
    let filled = false;
    if (pending && !pos) {
      if (bar.l < pending.limit) {
        const e = pending.limit, risk = e - pending.stop;
        if (risk > 0) {
          const target = pending.target; // the signal's own take-profit (4R from the signal close, which is the fill)
          pos ={ entry: e, risk, stop: pending.stop, idx: i, maxBars: pending.maxBars, t: bar.t, hh: e, locked: false,
            legs: x.legs.map((l) => ({ frac: l.frac, target: l.rr === null ? target : e + l.rr * risk, r: null, t: 0, why: '' })) };
          filled = true;
        }
        pending = null;
      } else if (i >= pending.expires) pending = null;
    }
    if (pos) {
      const p: Pos = pos;
      const open = p.legs.filter((l) => l.r === null);
      const closeAll = (px: number, f: number, why: string) => { for (const l of open) { l.r = legR(p, px, f, bar.t); l.t = bar.t; l.why = why; } };
      const stopWhy = p.stop > p.entry + 1e-12 && (x.trail !== null || p.locked) ? (p.locked ? 'profit_lock' : 'trail') : 'stop';
      if (bar.o <= p.stop) closeAll(bar.o * (1 - slip), taker, stopWhy);
      else if (bar.l <= p.stop) closeAll(p.stop * (1 - slip), taker, stopWhy);
      else {
        if (!filled) for (const l of open) if (Number.isFinite(l.target) && bar.h > l.target * (1 + x.through)) { l.r = legR(p, l.target, maker, bar.t); l.t = bar.t; l.why = 'target'; }
        const still = p.legs.filter((l) => l.r === null);
        if (still.length) {
          const v = afterTimeStop(te, { short: false, entry: p.entry, stop: p.stop, price: bar.c, held: i - p.idx, maxHold: p.maxBars, pad });
          if (v.close) for (const l of still) { l.r = legR(p, bar.c * (1 - slip), taker, bar.t); l.t = bar.t; l.why = 'time_stop'; }
          else if (v.stop !== p.stop) { p.stop = v.stop; p.locked = true; }
        }
      }
      if (p.legs.every((l) => l.r !== null)) {
        out.push({ id, asset, entryT: p.t, exitT: Math.max(...p.legs.map((l) => l.t)), r: p.legs.reduce((s, l) => s + l.frac * l.r!, 0), reasons: p.legs.map((l) => l.why) });
        pos = null;
      } else if (x.trail !== null) {
        // trail from the highest high since entry, known at this bar's close; on the fill bar only the close counts
        p.hh = Math.max(p.hh, filled ? bar.c : bar.h);
        if (p.hh >= p.entry + x.activateR * p.risk) p.stop = Math.max(p.stop, p.hh - x.trail * p.risk);
      }
    }
    if (!pos && !pending) {
      const s = sigs[i];
      if (s) pending = { limit: bar.c, stop: s.stop, target: s.target, maxBars: s.maxBars, expires: i + 1 };
    }
  }
  return out;
}

// ---- history and market breadth (as in market-filter-test.ts) ------------------------------------------------------
const bars = new Map<string, Candle[]>();
for (const a of HISTORY_COINS) { const b = loadHistory(a, '1h'); if (b.length > 1000) bars.set(a, b); }
const sma = (c: number[], n: number) => { const o = new Array<number>(c.length).fill(NaN); let s = 0; for (let i = 0; i < c.length; i++) { s += c[i]; if (i >= n) s -= c[i - n]; if (i >= n - 1) o[i] = s / n; } return o; };
const breadth = new Map<number, { up: number; n: number }>();
for (const b of bars.values()) {
  const c = b.map((x) => x.c), s50 = sma(c, 50 * 24);
  for (let i = 0; i < b.length; i++) {
    if (Number.isNaN(s50[i])) continue;
    const e = breadth.get(b[i].t) ?? { up: 0, n: 0 };
    e.n++; if (c[i] > s50[i]) e.up++;
    breadth.set(b[i].t, e);
  }
}
const above50 = (t: number) => { const e = breadth.get(t); return e && e.n >= 10 ? e.up / e.n : null; };

// ---- signals once, then every exit --------------------------------------------------------------------------------
const all = new Map<string, Trade[]>(EXITS.map((x) => [x.name, []]));
for (const id of ['breakout_week', 'momentum_24h']) {
  const s = strategyById.get(id)!, params = liveParams(id);
  console.error(`${id}: params ${JSON.stringify(params)}`);
  for (const [asset, b] of bars) {
    const sigs: SignalCache = new Array(b.length).fill(null);
    for (let i = s.minBars; i < b.length; i++) sigs[i] = s.evaluate(b.slice(Math.max(0, i + 1 - WINDOW), i + 1), params);
    if (CHECK) { // today's exit, no funding, must equal the backtester trade for trade
      const ref = backtest(b, s, params, { ...DEFAULT_BT, riskPct: 0.005, maxPositionPct: 0.5 }, 0, b.length, sigs).trades.filter((t) => t.reason !== 'end_of_data' && t.risk);
      const mine = run(id, asset, b, s.minBars, sigs, EXITS[0], 0);
      const bad = ref.length !== mine.length || ref.some((t, k) => t.entryT !== mine[k].entryT || t.exitT !== mine[k].exitT || Math.abs(t.pnl / t.risk! - mine[k].r) > 1e-6);
      if (bad) { console.error(`CHECK FAILED ${id} ${asset}: backtester ${ref.length} trades, this script ${mine.length}`); process.exit(1); }
    }
    for (const x of EXITS) all.get(x.name)!.push(...run(id, asset, b, s.minBars, sigs, x, FUNDING_PER_H));
  }
}
if (CHECK) console.error('check passed: today\'s exit reproduces the backtester on every coin and strategy');

// ---- scoring ---------------------------------------------------------------------------------------------------------
const avg = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);
const growth = (ts: Trade[]) => ts.reduce((e, t) => e * (1 + RISK * t.r), 1) - 1;
function maxDD(ts: Trade[]) {
  let eq = 1, peak = 1, dd = 0;
  for (const t of [...ts].sort((a, b) => a.exitT - b.exitT)) { eq *= 1 + RISK * t.r; peak = Math.max(peak, eq); dd = Math.max(dd, 1 - eq / peak); }
  return dd;
}
/** The live caps: at most `cap` open at once and one per coin, taking trades in entry order. */
function capped(ts: Trade[], cap: number) {
  const open: Trade[] = [], took: Trade[] = [];
  for (const t of [...ts].sort((a, b) => a.entryT - b.entryT)) {
    for (let i = open.length - 1; i >= 0; i--) if (open[i].exitT <= t.entryT) open.splice(i, 1);
    if (open.length >= cap || open.some((o) => o.asset === t.asset)) continue;
    open.push(t); took.push(t);
  }
  return took;
}
const pct = (x: number) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
const rr = (x: number) => `${x >= 0 ? '+' : ''}${x.toFixed(3)}R`;
const ref = all.get(EXITS[0].name)!.filter((t) => above50(t.entryT - H) !== null);
const from = Math.min(...ref.map((t) => t.entryT)), to = Math.max(...ref.map((t) => t.entryT)), mid = from + (to - from) / 2;
const q = (t: number) => { const d = new Date(t); return `${d.getUTCFullYear()}Q${Math.floor(d.getUTCMonth() / 3) + 1}`; };
const quarters = [...new Set(ref.map((t) => q(t.entryT)))].sort();
console.log(`two strategies x ${bars.size} coins, ${new Date(from).toISOString().slice(0, 10)} to ${new Date(to).toISOString().slice(0, 10)} (split ${new Date(mid).toISOString().slice(0, 10)}); funding ${FUNDING_PER_H * 8 * 100}% per 8h`);

const rows: Record<string, unknown>[] = [];
for (const filtered of [true, false]) {
  console.log(`\n${filtered ? 'WITH the 30% market filter (live since Dec 16)' : 'WITHOUT the market filter'}`);
  console.log(['exit'.padEnd(26), 'trades', ' win%', 'avg win', '  avg R', '1st half', '2nd half', 'breakout', 'momentum', '| cap 20: return', 'max DD', '| cap 12: return', 'max DD'].join('  '));
  for (const x of EXITS) {
    const ts = all.get(x.name)!.filter((t) => { const a = above50(t.entryT - H); return a !== null && (!filtered || a >= 0.3); });
    const wins = ts.filter((t) => t.r > 0);
    const h1 = ts.filter((t) => t.entryT < mid), h2 = ts.filter((t) => t.entryT >= mid);
    const c20 = capped(ts, 20), c12 = capped(ts, 12);
    const by = (id: string) => avg(ts.filter((t) => t.id === id).map((t) => t.r));
    const reasons: Record<string, number> = {};
    for (const t of ts) for (const w of t.reasons) reasons[w] = (reasons[w] ?? 0) + 1;
    rows.push({ filtered, exit: x.name, n: ts.length, win: wins.length / ts.length, avgWin: avg(wins.map((t) => t.r)), avgR: avg(ts.map((t) => t.r)),
      h1: avg(h1.map((t) => t.r)), h2: avg(h2.map((t) => t.r)), breakout: by('breakout_week'), momentum: by('momentum_24h'),
      cap20: { n: c20.length, ret: growth(c20), dd: maxDD(c20), byQ: Object.fromEntries(quarters.map((Q) => [Q, growth(c20.filter((t) => q(t.entryT) === Q))])) },
      cap12: { n: c12.length, ret: growth(c12), dd: maxDD(c12) }, reasons, best: Math.max(...ts.map((t) => t.r)) });
    console.log([x.name.padEnd(26), String(ts.length).padStart(6), `${(wins.length / ts.length * 100).toFixed(0)}%`.padStart(5), rr(avg(wins.map((t) => t.r))).padStart(7),
      rr(avg(ts.map((t) => t.r))).padStart(7), rr(avg(h1.map((t) => t.r))).padStart(8), rr(avg(h2.map((t) => t.r))).padStart(8), rr(by('breakout_week')).padStart(8), rr(by('momentum_24h')).padStart(8),
      '|', pct(growth(c20)).padStart(13), pct(-maxDD(c20)).padStart(6), '|', pct(growth(c12)).padStart(13), pct(-maxDD(c12)).padStart(6)].join('  '));
  }
}
console.log('\nwith the filter, cap 20: return by quarter');
console.log(['exit'.padEnd(26), ...quarters.map((Q) => Q.padStart(7))].join(' '));
for (const r of rows.filter((r) => r.filtered) as any[]) console.log([r.exit.padEnd(26), ...quarters.map((Q) => pct(r.cap20.byQ[Q]).padStart(7))].join(' '));
// a few big rally weeks can carry a whole-account result: count the coins where each exit made more R than today's
console.log('\nwith the filter: coins where the exit made more total R than today\'s (of those with trades)');
const filt = (ts: Trade[]) => ts.filter((t) => { const a = above50(t.entryT - H); return a !== null && a >= 0.3; });
const perCoin = (ts: Trade[]) => { const m = new Map<string, number>(); for (const t of ts) m.set(t.asset, (m.get(t.asset) ?? 0) + t.r); return m; };
const base = perCoin(filt(all.get(EXITS[0].name)!));
for (const x of EXITS.slice(1)) {
  const m = perCoin(filt(all.get(x.name)!));
  const coinsAll = [...new Set([...base.keys(), ...m.keys()])];
  const better = coinsAll.filter((a) => (m.get(a) ?? 0) > (base.get(a) ?? 0)).length;
  (rows.find((r) => r.filtered && r.exit === x.name) as any).coinsBetter = `${better}/${coinsAll.length}`;
  console.log(x.name.padEnd(26), `${better}/${coinsAll.length}`);
}
console.log('\nwith the filter: how trades ended, and the best single trade');
for (const r of rows.filter((r) => r.filtered) as any[]) console.log(r.exit.padEnd(26), JSON.stringify(r.reasons), `best ${rr(r.best)}`);
await Bun.write(join(import.meta.dir, '..', 'data', 'exit-test.json'), JSON.stringify({ ts: Date.now(), from, to, mid, fundingPerH: FUNDING_PER_H, quarters, rows }, null, 1));
