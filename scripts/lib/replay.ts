// The live rules replayed on a list of coins (scripts/old-years-test.ts says which lists there are), with the market reading,
// each coin's strength and its place by dollars traded, all as known at the time. Shared by the research scripts.
import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Candle } from '../../shared/types';
import { backtest, DEFAULT_BT, WINDOW, type SignalCache } from '../../server/trading/backtest';
import { strategyById } from '../../server/trading/strategies';
import { HISTORY_COINS } from '../../server/trading/history';
import { ADAPTIVE_RULES } from '../../server/trading/adaptive';
import { adx, ema } from '../../shared/indicators';
import { OTHERS, SPLIT, fairPrices, oldPrices, segments, unsplit, type Fair } from './old-prices';
import type { AccountTrade, Sizer } from './account';
import { rng } from './rng';

export const H = 3_600_000, DAY = 24 * H, CUT = 0.3, FUNDING_PER_H = 0.0001 / 8, RECENT = Date.UTC(2025, 1, 5), LIST = 40, BIG = 10;
export const LONGS = ['breakout_week', 'momentum_24h'], SHORT = 'failed_breakout_1h';
export const GROUPS = ['live', 'others', 'others-new', 'recent', 'all', 'all-new', 'fair-early', 'fair-old', 'fair-new'];
export const data = (f: string) => join(import.meta.dir, '..', '..', 'data', f);
export type Seg = { asset: string; b: Candle[]; up: Set<number> };
export type T = AccountTrade & { id: string; reason: string };
export type Keep = (s: Seg, t: number) => boolean;
/** rr: another target for the same signals (a multiple of the stop distance, before and after the cost floor); maxBars: another timer;
 *  funding: what a trade really paid as a share of its size (negative when it was paid), asked for buys and shorts; null falls
 *  back to 0.01% per 8 hours for buys and nothing for shorts */
export type RunOptions = { rr?: number; maxBars?: number; funding?: (asset: string, from: number, to: number, short: boolean) => number | null };

export function replay(GROUP: string, TOP = 0) {
if (!GROUPS.includes(GROUP)) throw new Error(`say which group: ${GROUPS.join(', ')}`);
const FAIR = GROUP.startsWith('fair');
// ---- live settings -------------------------------------------------------------------------------------------------
const params = new Map<string, Record<string, number>>();
{
  const db = existsSync(data('axon.db')) ? new Database(data('axon.db'), { readonly: true }) : null;
  db?.exec('PRAGMA busy_timeout=15000');
  for (const id of [...LONGS, SHORT]) {
    const r = db?.query('SELECT params FROM strategies WHERE id=?').get(id) as { params: string } | null | undefined;
    params.set(id, { ...strategyById.get(id)!.defaults, ...(r?.params ? JSON.parse(r.params) : {}) });
  }
  db?.close();
}

// ---- prices. A coin that vanished for over a week (XRP was off Coinbase from 2021 to 2023) starts afresh when it returns ---
const segs: Seg[] = []; let fair: Fair | null = null;
/** Bars whose signal the live bot would see labelled "trending_up": its label is refreshed after the signal goes out, so it
 *  still describes the bar before (matched all 110 labels saved with real signals by Dec 22). */
function risers(b: Candle[]): Set<number> {
  const c = b.map((x) => x.c), e = ema(c, 50), a = adx(b.map((x) => x.h), b.map((x) => x.l), c, 14).adx, out = new Set<number>();
  for (let i = 7; i < b.length; i++) if (a[i - 1] > 22 && (e[i - 1] - e[i - 7]) / e[i - 7] > 0.002) out.add(b[i].t);
  return out;
}
if (FAIR) {
  const [lo, hi] = GROUP === 'fair-early' ? [0, Date.UTC(2020, 6, 1)] : GROUP === 'fair-old' ? [Date.UTC(2020, 6, 1), SPLIT] : [RECENT, Infinity];
  fair = fairPrices(lo - 60 * DAY, Math.min(hi, 9e15));
  for (const asset of fair.daily.keys()) for (const x of unsplit(fair.hourly(asset), H)) for (const b of segments(x)) segs.push({ asset, b, up: risers(b) });
} else {
  const both = GROUP.startsWith('all'), names = both ? [...HISTORY_COINS, ...OTHERS] : GROUP === 'live' || GROUP === 'recent' ? HISTORY_COINS : OTHERS;
  // 60 days before the recent start are loaded too, so the market can be measured from its first day
  const [lo, hi] = ['live', 'others', 'all'].includes(GROUP) ? [0, SPLIT] : [RECENT - 60 * DAY, Infinity];
  const got = oldPrices(names, lo, hi);
  if (names !== HISTORY_COINS && OTHERS.some((a) => !got.has(a)) && lo === 0) console.log(`MISSING ${OTHERS.filter((a) => !got.has(a)).join(', ')}: finish the download first`);
  for (const [asset, rows] of got) for (const b of segments(rows)) segs.push({ asset, b, up: risers(b) });
}
const START = GROUP === 'fair-early' ? 0 : GROUP === 'fair-old' ? Date.UTC(2020, 6, 1) : GROUP === 'others' || GROUP === 'all' ? Date.UTC(2021, 6, 1) : GROUP === 'live' ? 0 : RECENT;

// ---- the market at each bar's close ----------------------------------------------------------------------------------
const breadth = new Map<number, { up: number; n: number }>(), rets = new Map<number, [Seg, number][]>();
for (const s of segs) {
  const { b } = s; let sum = 0;
  const listed = (t: number) => !fair || fair.place(s.asset, t) <= LIST; // only the coins on the list that day count
  for (let i = 0; i < b.length; i++) {
    sum += b[i].c; if (i >= 1200) sum -= b[i - 1200].c;
    if (i >= 1199 && b[i].t - b[i - 1199].t <= 60 * DAY && listed(b[i].t)) { const e = breadth.get(b[i].t) ?? { up: 0, n: 0 }; e.n++; if (b[i].c > sum / 1200) e.up++; breadth.set(b[i].t, e); }
    if (i >= 720 && b[i].t - b[i - 720].t <= 36 * DAY && listed(b[i].t)) { const v: [Seg, number] = [s, b[i].c / b[i - 720].c - 1], g = rets.get(b[i].t); if (g) g.push(v); else rets.set(b[i].t, [v]); }
  }
}
const above50 = (t: number) => { const e = breadth.get(t); return e && e.n >= 10 && t >= START ? e.up / e.n : null; };
/** each coin's rank by 30-day return, 0 weakest to 1 strongest */
const rank = new Map<Seg, Map<number, number>>(segs.map((s) => [s, new Map()]));
for (const [t, v] of rets) if (v.length >= 10) v.sort((x, y) => x[1] - y[1]).forEach(([s], i) => rank.get(s)!.set(t, i / (v.length - 1)));

/** each coin's place by dollars traded over the last 30 days, updated daily */
const volRank = new Map<number, Map<Seg, number>>();
if (!fair) {
  const at = new Map<number, [Seg, number][]>();
  for (const s of segs) { let v = 0; const { b } = s; for (let i = 0; i < b.length; i++) { v += b[i].c * b[i].v; if (i >= 720) v -= b[i - 720].c * b[i - 720].v; if (i >= 719 && b[i].t % DAY === 0) { const e = at.get(b[i].t); if (e) e.push([s, v]); else at.set(b[i].t, [[s, v]]); } } }
  for (const [t, v] of at) volRank.set(t, new Map(v.sort((x, y) => y[1] - x[1]).map(([s], i) => [s, i + 1])));
}
const place = (s: Seg, t: number) => (fair ? fair.place(s.asset, t) : volRank.get(Math.floor(t / DAY) * DAY)?.get(s) ?? Infinity);

// ---- replay ----------------------------------------------------------------------------------------------------------
const cache = new Map<string, Map<Seg, SignalCache>>();
/** Rules out most bars without building the window: a weekly breakout closes above every recent high, momentum above the close lb hours ago. */
const possible = (id: string, b: Candle[], i: number, p: Record<string, number>) =>
  id === 'breakout_week' ? b[i].c > b[i - 1].h && b[i].c > b[i - 2].h && b[i].c > b[i - 3].h && b[i].c > b[i - 6].h : id === 'momentum_24h' ? b[i].c > b[i - p.lb].c : true;
function sigsOf(id: string, s: Seg): SignalCache {
  const p = params.get(id)!, m = cache.get(id) ?? new Map<Seg, SignalCache>(); cache.set(id, m);
  let out = m.get(s);
  if (!out) {
    const st = strategyById.get(id)!; out = new Array(s.b.length).fill(null) as SignalCache;
    for (let i = st.minBars; i < s.b.length; i++) if (above50(s.b[i].t) !== null && (!fair || place(s, s.b[i].t) <= LIST) && possible(id, s.b, i, p)) out[i] = st.evaluate(s.b.slice(Math.max(0, i + 1 - WINDOW), i + 1), p);
    m.set(s, out);
  }
  return out;
}
function run(ids: string[], keep0: Keep, { rr, maxBars, funding }: RunOptions = {}): T[] {
  const cap = TOP || (fair ? LIST : 0), keep: Keep = cap ? (s, t) => place(s, t) <= cap && keep0(s, t) : keep0;
  const out: T[] = [];
  for (const id of ids) for (const s of segs) {
    const p = params.get(id)!, k = rr ? rr / p.rr : 1;
    const sigs = sigsOf(id, s).map((x, i) => (x && keep(s, s.b[i].t) ? (k === 1 && !maxBars ? x : { ...x, target: x.ref + (x.target - x.ref) * k, maxBars: maxBars ?? x.maxBars }) : null));
    for (const t of backtest(s.b, strategyById.get(id)!, p, { ...DEFAULT_BT, riskPct: 0.005, maxPositionPct: 0.5 }, 0, s.b.length, sigs).trades) {
      if (!t.risk) continue; // a trade still open at the end, or when its coin was dropped, counts at the last price
      const stopFrac = t.risk / (t.entry * t.qty), short = t.side === 'short', flat = short ? 0 : (FUNDING_PER_H * (t.exitT - t.entryT)) / H;
      out.push({ id, asset: s.asset, entryT: t.entryT, exitT: t.exitT, stopFrac, reason: t.reason, r: t.pnl / t.risk - (funding?.(s.asset, t.entryT, t.exitT, short) ?? flat) / stopFrac });
    }
  }
  return out;
}
const healthy: Keep = (_, t) => above50(t)! >= CUT, weak: Keep = (_, t) => above50(t)! < CUT, any: Keep = () => true;
/** the shorts the bot really takes: weak market, and the coin itself not trending up */
const live: Keep = (s, t) => weak(s, t) && !s.up.has(t), refused: Keep = (s, t) => weak(s, t) && s.up.has(t);

const times = [...breadth].filter(([t]) => above50(t) !== null).map(([t]) => t);
const from = times.reduce((m, t) => Math.min(m, t), Infinity), to = times.reduce((m, t) => Math.max(m, t), 0);
return { segs, fair, breadth, above50, rank, place, run, healthy, weak, any, live, refused, times, from, to };
}

export const avg = (x: { r: number }[]) => (x.length ? x.reduce((q, y) => q + y.r, 0) / x.length : 0);
/** Runs of four weeks resampled, since coins move together and the market stays healthy or weak for weeks: a 90% range for the average, or for x's average less y's. */
export function range(x: T[], y?: T[], n = 1500): [number, number] {
  const wk = new Map<number, number[]>();
  for (const [ts, o] of [[x, 0], [y ?? [], 2]] as const) for (const t of ts) { const w = Math.floor(t.entryT / (28 * DAY)), e = wk.get(w) ?? [0, 0, 0, 0]; e[o] += t.r; e[o + 1]++; wk.set(w, e); }
  const v = [...wk.values()], rnd = rng(7), out: number[] = [];
  for (let i = 0; i < n; i++) { const s = [0, 0, 0, 0]; for (let j = 0; j < v.length; j++) { const e = v[Math.floor(rnd() * v.length)]; for (let q = 0; q < 4; q++) s[q] += e[q]; } if (s[1] && (!y || s[3])) out.push(s[0] / s[1] - (y ? s[2] / s[3] : 0)); }
  out.sort((a, b) => a - b); return [out[Math.floor(out.length * 0.05)], out[Math.floor(out.length * 0.95)]];
}
/** adaptive-v1 as it runs live: each strategy's bet moves after every closed trade */
export const adaptive = (): Sizer => { const m = new Map<string, number>(), key = (t: AccountTrade) => (t as T).id; return {
  at: (t) => m.get(key(t)) ?? 1,
  closed: (t) => m.set(key(t), Math.min(ADAPTIVE_RULES.max, Math.max(ADAPTIVE_RULES.min, (m.get(key(t)) ?? 1) * (t.r < 0 ? ADAPTIVE_RULES.onLoss : ADAPTIVE_RULES.onWin)))) }; };
