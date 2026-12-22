// What else could make the live strategies better? Exits (exit-test.ts), entries (entry-test.ts) and the market filters
// (market-filter-test.ts, short-filter-test.ts) are done. This tries what was left, on two years of 1h bars of every coin:
//   1. The pause for shorts: what does the whole account make with shorts always on, paused in healthy markets, or off?
//      (It was found on these same two years, so this measures its size; it is not a second, independent test of it.)
//   2. A second short for weak markets: mean_reversion_bb_short_1h was the only other hourly strategy that made money
//      there. It has to beat random-timing shorts with the same stops, or it is only being paid for the market falling.
//   3. Ten ways to be pickier about which long signals to take, on top of today's 30% market filter.
// Everything runs with the live rules: limit entry for one bar, fees, slippage, the profit-lock time exit, longs paying
// funding at 0.01% per 8 hours (shorts are not credited for it), the live parameters, and the live caps for account returns
// (scripts/lib/account.ts). A signal that is refused opens nothing, so the next one on that coin can trade, as live.
// Not replayed: the bot's scoring step, which turns down some signals (mostly by trend) that this takes.
//
// Decided before the first run. A long rule passes only if it beats today's average R in BOTH halves of the history and for
// BOTH strategies, and the account makes more than today's best tie order with a worst drop no more than 2 points deeper.
// The second short passes only if it makes money and beats random shorts in both halves, on at least 24 of 40 coins, and the
// account makes more with it, on the same terms. Ten rules are tried, so the best one is flattered a little by luck.
//   nice bun scripts/improve-test.ts               (about 15 seconds)
//
// --strength then tries to break the one rule that passed (only buy coins in the stronger half over 30 days): other
// look-backs and cut-offs (a real effect should not live at one setting only), every quarter, what the refused trades made,
// the mirror rule for shorts, and 300 runs in which each coin is judged by some other coin's strength. If those do as well,
// the rule is luck. Ten rules were tried, so fewer than about 1 in 200 of them should match it to be convincing.
// Result, Dec 22 2026: 3 of 300 matched it (14 of 900 in a separate check) and it does nothing at 60 or 90 days. Close, but
// short of that bar, so it is not live. Run this again once the market filter has let a few dozen buys through: the "since
// it was picked" line is the fair test.
//   nice bun scripts/improve-test.ts --strength    (about a minute)
import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Candle } from '../shared/types';
import { backtest, DEFAULT_BT, WINDOW, type SignalCache } from '../server/trading/backtest';
import { controlSignals } from '../server/trading/deep-evidence';
import { strategyById } from '../server/trading/strategies';
import { HISTORY_COINS, loadHistory } from '../server/trading/history';
import { account, type AccountTrade } from './lib/account';
import { rng } from './lib/rng';

const H = 3_600_000, DAY = 24 * H, CUT = 0.3, FUNDING_PER_H = 0.0001 / 8;
const LONGS = ['breakout_week', 'momentum_24h'], SHORT = 'failed_breakout_1h', SHORT2 = 'mean_reversion_bb_short_1h';
const DB = join(import.meta.dir, '..', 'data', 'axon.db');
const params = new Map<string, Record<string, number>>();
{
  const db = existsSync(DB) ? new Database(DB, { readonly: true }) : null;
  for (const id of [...LONGS, SHORT, SHORT2]) {
    const r = db?.query('SELECT params FROM strategies WHERE id=?').get(id) as { params: string } | null | undefined;
    params.set(id, { ...strategyById.get(id)!.defaults, ...(r?.params ? JSON.parse(r.params) : {}) });
  }
  db?.close();
}

// ---- what is known at a signal bar's close: the market, and the coin against it ------------------------------------
const bars = new Map<string, Candle[]>();
for (const a of HISTORY_COINS) { const b = loadHistory(a, '1h'); if (b.length > 1000) bars.set(a, b); }
type Coin = { sma50: (number | null)[]; ret30: (number | null)[]; volX: (number | null)[]; atr: (number | null)[]; atrMed: (number | null)[] };
const coin = new Map<string, Coin>(), breadth = new Map<number, { up: number; n: number }>(), rets = new Map<number, number[]>(), btcUp = new Map<number, boolean>();
for (const [a, b] of bars) {
  const n = b.length, c: Coin = { sma50: new Array(n).fill(null), ret30: new Array(n).fill(null), volX: new Array(n).fill(null), atr: new Array(n).fill(null), atrMed: new Array(n).fill(null) };
  let s = 0, v = 0, tr = 0; const trs: number[] = [];
  for (let i = 0; i < n; i++) {
    s += b[i].c; if (i >= 1200) s -= b[i - 1200].c;
    if (i >= 1199) {
      c.sma50[i] = s / 1200;
      const up = b[i].c > s / 1200, e = breadth.get(b[i].t) ?? { up: 0, n: 0 };
      e.n++; if (up) e.up++; breadth.set(b[i].t, e);
      if (a === 'BTC') btcUp.set(b[i].t, up);
    }
    if (i >= 720) { const r = b[i].c / b[i - 720].c - 1; c.ret30[i] = r; const g = rets.get(b[i].t); if (g) g.push(r); else rets.set(b[i].t, [r]); }
    if (i >= 168) c.volX[i] = v > 0 ? b[i].v / (v / 168) : null; // against the week before, not counting this bar
    v += b[i].v; if (i >= 168) v -= b[i - 168].v;
    trs[i] = (i ? Math.max(b[i].h, b[i - 1].c) - Math.min(b[i].l, b[i - 1].c) : b[i].h - b[i].l) / b[i].c;
    tr += trs[i]; if (i >= 14) tr -= trs[i - 14];
    if (i >= 13) c.atr[i] = tr / 14;
    if (i >= 720 && i % 24 === 0) { const w = trs.slice(i - 720, i).sort((x, y) => x - y); c.atrMed[i] = w[360]; } else if (i) c.atrMed[i] = c.atrMed[i - 1]; // refreshed daily
  }
  coin.set(a, c);
}
const above50 = (t: number) => { const e = breadth.get(t); return e && e.n >= 10 ? e.up / e.n : null; };
const medRet = new Map([...rets].map(([t, r]) => [t, [...r].sort((x, y) => x - y)[r.length >> 1]]));

// ---- the ten pickier rules, each on top of the 30% market filter ---------------------------------------------------
type At = { a: string; i: number; t: number; b: Candle[]; c: Coin };
const RULES: { name: string; ok: (x: At) => boolean }[] = [
  { name: "today's rules", ok: () => true },
  { name: 'coin above its own 50-day avg', ok: ({ b, i, c }) => c.sma50[i] !== null && b[i].c > c.sma50[i]! },
  { name: 'coin in the stronger half, 30d', ok: ({ c, i, t }) => c.ret30[i] !== null && c.ret30[i]! >= (medRet.get(t) ?? Infinity) },
  { name: 'BTC above its 50-day avg', ok: ({ t }) => btcUp.get(t) === true },
  { name: 'breadth higher than a week ago', ok: ({ t }) => { const x = above50(t), y = above50(t - 7 * DAY); return x !== null && y !== null && x > y; } },
  { name: '40% of coins above 50-day', ok: ({ t }) => (above50(t) ?? 0) >= 0.4 },
  { name: '50% of coins above 50-day', ok: ({ t }) => (above50(t) ?? 0) >= 0.5 },
  { name: 'volume 2x the week\'s average', ok: ({ c, i }) => (c.volX[i] ?? 0) >= 2 },
  { name: 'signal bar under 2 average bars', ok: ({ b, i, c }) => c.atr[i - 1] != null && (b[i].h - b[i].l) / b[i].c < 2 * c.atr[i - 1]! },
  { name: 'calm: swings below 30-day normal', ok: ({ c, i }) => c.atr[i - 1] != null && c.atrMed[i] != null && c.atr[i - 1]! < c.atrMed[i]! },
  { name: 'lively: swings above normal', ok: ({ c, i }) => c.atr[i - 1] != null && c.atrMed[i] != null && c.atr[i - 1]! >= c.atrMed[i]! },
];

const PICKED = Date.UTC(2026, 11, 22, 21); // when --strength was first run
const STRENGTH = process.argv.includes('--strength');
// ---- replay --------------------------------------------------------------------------------------------------------
type T = AccountTrade & { id: string };
const sigsOf = (id: string, b: Candle[], p = params.get(id)!): SignalCache => {
  const s = strategyById.get(id)!, out: SignalCache = new Array(b.length).fill(null);
  for (let i = s.minBars; i < b.length; i++) out[i] = s.evaluate(b.slice(Math.max(0, i + 1 - WINDOW), i + 1), p);
  return out;
};
function replay(id: string, a: string, b: Candle[], sigs: SignalCache, keep: (x: At) => boolean): T[] {
  const c = coin.get(a)!, masked = sigs.map((s, i) => (s && above50(b[i].t) !== null && keep({ a, i, t: b[i].t, b, c }) ? s : null)); // unmeasured market: skipped everywhere
  return backtest(b, strategyById.get(id)!, params.get(id)!, { ...DEFAULT_BT, riskPct: 0.005, maxPositionPct: 0.5 }, 0, b.length, masked).trades
    .filter((t) => t.reason !== 'end_of_data' && t.risk)
    .map((t) => {
      const stopFrac = t.risk! / (t.entry * t.qty);
      return { id, asset: a, entryT: t.entryT, exitT: t.exitT, stopFrac, r: t.pnl / t.risk! - (t.side === 'short' ? 0 : (FUNDING_PER_H * (t.exitT - t.entryT)) / H / stopFrac) };
    });
}
const healthy = (x: At) => above50(x.t)! >= CUT, weak = (x: At) => !healthy(x);
const longs = RULES.map(() => [] as T[]);
const sh2d = { weak: [] as T[], ctrl: [] as T[] }; // the second short at its built-in settings, not the ones research has since picked
const sh = { all: [] as T[], weak: [] as T[], ctrl: [] as T[] }, sh2 = { all: [] as T[], weak: [] as T[], ctrl: [] as T[] };
let k = 0;
if (!STRENGTH) for (const [a, b] of bars) {
  for (const id of LONGS) { const sigs = sigsOf(id, b); RULES.forEach((r, j) => longs[j].push(...replay(id, a, b, sigs, (x) => healthy(x) && r.ok(x)))); }
  for (const [id, o] of [[SHORT, sh], [SHORT2, sh2]] as const) {
    const sigs = sigsOf(id, b);
    o.all.push(...replay(id, a, b, sigs, () => true)); o.weak.push(...replay(id, a, b, sigs, weak));
    // random timing inside weak markets only: the same stops, targets and hold times, about half as many entries a run, five runs
    for (let q = 0; q < 5; q++) o.ctrl.push(...replay(id, a, b, controlSignals(b, sigs.map((s, i) => (s && (above50(b[i].t) ?? 1) < CUT ? s : null)), 1200, 1000 * ++k + q), weak));
  }
  const d = sigsOf(SHORT2, b, strategyById.get(SHORT2)!.defaults);
  sh2d.weak.push(...replay(SHORT2, a, b, d, weak));
  for (let q = 0; q < 5; q++) sh2d.ctrl.push(...replay(SHORT2, a, b, controlSignals(b, d.map((s, i) => (s && (above50(b[i].t) ?? 1) < CUT ? s : null)), 1200, 1000 * ++k + q), weak));
}

// ---- report --------------------------------------------------------------------------------------------------------
const times = [...breadth].filter(([, e]) => e.n >= 10).map(([t]) => t);
const from = times.reduce((m, t) => Math.min(m, t), Infinity), to = times.reduce((m, t) => Math.max(m, t), 0), mid = (from + to) / 2;
const avg = (x: T[]) => (x.length ? x.reduce((q, y) => q + y.r, 0) / x.length : 0);
const f = (x: number) => `${x >= 0 ? '+' : ''}${x.toFixed(3)}`, pc = (x: number) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
const half = (x: T[], h: 0 | 1) => x.filter((y) => (y.entryT < mid) === (h === 0));
const halves = (x: T[]) => `${f(avg(half(x, 0)))} / ${f(avg(half(x, 1)))}`;
const coinsUp = (x: T[]) => { const m = new Map<string, number>(); for (const y of x) m.set(y.asset, (m.get(y.asset) ?? 0) + y.r); return `${[...m.values()].filter((v) => v > 0).length}/${m.size}`; };
const year = (t: number) => String(new Date(t).getUTCFullYear());
const acct = (x: T[]) => account(x, undefined, year);
const line = (r: ReturnType<typeof acct>) => `${pc(r.ret)} (${pc(r.lo)} to ${pc(r.hi)}), worst drop ${(r.dd * 100).toFixed(1)}%, ${r.n} trades; ${Object.entries(r.by).map(([p, v]) => `${p} ${pc(v)}`).join(', ')}`;
/** Whole days resampled (coins move together): how often x's average is no better than y's. */
function doubt(x: T[], y: T[], n = 2000) {
  const days = new Map<number, number[]>();
  for (const [ts, o] of [[x, 0], [y, 2]] as const) for (const t of ts) { const d = Math.floor(t.entryT / DAY), e = days.get(d) ?? [0, 0, 0, 0]; e[o] += t.r; e[o + 1]++; days.set(d, e); }
  const v = [...days.values()], rnd = rng(7); let bad = 0;
  for (let i = 0; i < n; i++) { const s = [0, 0, 0, 0]; for (let j = 0; j < v.length; j++) { const e = v[Math.floor(rnd() * v.length)]; for (let q = 0; q < 4; q++) s[q] += e[q]; } if (s[0] / s[1] <= s[2] / s[3]) bad++; }
  return `${((bad / n) * 100).toFixed(0)}%`;
}
const day = (t: number) => new Date(t).toISOString().slice(0, 10);
if (STRENGTH) strength(); else main();

function main() {
console.log(`${bars.size} coins, ${day(from)} to ${day(to)} (split ${day(mid)}); weak = under ${CUT * 100}% of coins above their 50-day average`);

console.log('\n1. the whole account');
const base = acct(longs[0]);
const A: [string, T[]][] = [['longs only', longs[0]], ['+ shorts, always on (before)', [...longs[0], ...sh.all]], ['+ shorts, weak markets only (the pause)', [...longs[0], ...sh.weak]], ['+ second short, weak markets only', [...longs[0], ...sh.weak, ...sh2.weak]], ['+ second short at built-in settings', [...longs[0], ...sh.weak, ...sh2d.weak]]];
for (const [name, x] of A) console.log(name.padEnd(40), line(x === longs[0] ? base : acct(x)));
// shorts pay when perp funding is negative, as it was in the month before this ran (about -14% a year, all coins averaged)
const paying = (x: T[]) => x.map((t) => (t.id === SHORT || t.id === SHORT2 ? { ...t, r: t.r - (0.15 * (t.exitT - t.entryT)) / H / 8760 / t.stopFrac } : t));
console.log('the same if shorts pay 15% a year in funding');
for (const [name, x] of A.slice(1)) console.log(name.padEnd(40), line(acct(paying(x))));

console.log('\n2. shorts in weak markets against random-timing shorts there (R a trade, halves)');
for (const [id, o] of [[SHORT, sh], [SHORT2, sh2], [`${SHORT2}*`, sh2d]] as const)
  console.log(id.padEnd(28), String(o.weak.length).padStart(5), f(avg(o.weak)), 'halves', halves(o.weak), '| random', f(avg(o.ctrl)), 'halves', halves(o.ctrl), `| coins up ${coinsUp(o.weak)} | chance it is no better than random ${doubt(o.weak, o.ctrl)}`);

console.log('* at its built-in settings');
console.log('\n3. pickier long rules, on top of the 30% filter (R a trade)');
const id0 = LONGS.map((id) => avg(longs[0].filter((t) => t.id === id)));
RULES.forEach((r, j) => {
  const x = longs[j], a = j ? acct(x) : base, by = LONGS.map((id) => avg(x.filter((t) => t.id === id)));
  const pass = j > 0 && ([0, 1] as const).every((h) => avg(half(x, h)) > avg(half(longs[0], h))) && by.every((v, q) => v > id0[q]) && a.ret > base.hi && a.dd <= base.dd + 0.02;
  console.log(r.name.padEnd(34), String(x.length).padStart(5), f(avg(x)), 'halves', halves(x), `| ${LONGS.map((id, q) => `${id.split('_')[0]} ${f(by[q])}`).join(' ')} | account ${pc(a.ret)} (${pc(a.lo)} to ${pc(a.hi)}), drop ${(a.dd * 100).toFixed(1)}%${j ? ` | no better: ${doubt(x, longs[0])} ${pass ? 'PASS' : 'no'}` : ''}`);
});
}

/** Trying to break "only buy coins in the stronger half over 30 days". */
function strength() {
  const sigs = new Map<string, SignalCache>();
  for (const [a, b] of bars) for (const id of [...LONGS, SHORT]) sigs.set(`${id}|${a}`, sigsOf(id, b));
  const run = (ids: string[], keep: (x: At) => boolean) => [...bars].flatMap(([a, b]) => ids.flatMap((id) => replay(id, a, b, sigs.get(`${id}|${a}`)!, keep)));
  /** each coin's rank by return over the last `days` days, 0 weakest to 1 strongest, by bar time */
  const ranks = (days: number) => {
    const at = new Map<number, [string, number][]>(), out = new Map<string, Map<number, number>>([...bars.keys()].map((a) => [a, new Map()]));
    for (const [a, b] of bars) for (let i = days * 24; i < b.length; i++) { const v: [string, number] = [a, b[i].c / b[i - days * 24].c - 1], e = at.get(b[i].t); if (e) e.push(v); else at.set(b[i].t, [v]); }
    for (const [t, v] of at) if (v.length >= 10) v.sort((x, y) => x[1] - y[1]).forEach(([a], i) => out.get(a)!.set(t, i / (v.length - 1)));
    return out;
  };
  const today = run(LONGS, healthy), base = acct(today);
  const show = (name: string, x: T[]) => { const a = acct(x); console.log(name.padEnd(36), String(x.length).padStart(5), f(avg(x)), 'halves', halves(x), `| ${LONGS.map((id) => `${id.split('_')[0]} ${f(avg(x.filter((t) => t.id === id)))}`).join(' ')} | account ${pc(a.ret)} (${pc(a.lo)} to ${pc(a.hi)}), drop ${(a.dd * 100).toFixed(1)}%`); };
  console.log(`${bars.size} coins, ${day(from)} to ${day(to)} (split ${day(mid)}); long rules on top of the 30% filter\n`);
  show("today's rules", today);
  const r30 = ranks(30);
  for (const d of [7, 14, 30, 60, 90]) { const r = d === 30 ? r30 : ranks(d); show(`stronger half over ${d} days`, run(LONGS, (x) => healthy(x) && (r.get(x.a)!.get(x.t) ?? 0) > 0.5)); }
  for (const c of [0.3, 0.4, 0.6, 0.7]) show(`strongest ${Math.round((1 - c) * 100)}% over 30 days`, run(LONGS, (x) => healthy(x) && (r30.get(x.a)!.get(x.t) ?? 0) > c));
  const kept = run(LONGS, (x) => healthy(x) && (r30.get(x.a)!.get(x.t) ?? 0) > 0.5);
  show('refused by it: weaker half, 30 days', run(LONGS, (x) => healthy(x) && (r30.get(x.a)!.get(x.t) ?? 1) <= 0.5));
  // the only clean evidence is what happens after the rule was picked: this fills in as new trades come
  const later = (x: T[]) => x.filter((t) => t.entryT > PICKED);
  console.log(`\nsince it was picked (${day(PICKED)}): today's rules ${f(avg(later(today)))} (${later(today).length}), the rule ${f(avg(later(kept)))} (${later(kept).length})`);
  const q = (t: number) => { const d = new Date(t); return `${d.getUTCFullYear()}Q${Math.floor(d.getUTCMonth() / 3) + 1}`; };
  console.log('\nby quarter, today against the rule');
  for (const p of [...new Set(today.map((t) => q(t.entryT)))].sort()) { const a = today.filter((t) => q(t.entryT) === p), b = kept.filter((t) => q(t.entryT) === p); console.log(p, f(avg(a)), `(${a.length})`, '->', f(avg(b)), `(${b.length})`); }
  const sW = run([SHORT], weak), sR = run([SHORT], (x) => weak(x) && (r30.get(x.a)!.get(x.t) ?? 1) <= 0.5), sS = run([SHORT], (x) => weak(x) && (r30.get(x.a)!.get(x.t) ?? 0) > 0.5);
  console.log(`\nshorts in weak markets: all ${f(avg(sW))} (${sW.length}), halves ${halves(sW)}; only the weaker half ${f(avg(sR))} (${sR.length}), halves ${halves(sR)}; the stronger half ${f(avg(sS))} (${sS.length}), halves ${halves(sS)}`);
  console.log('account with shorts paused in healthy markets: today', line(acct([...today, ...sW])));
  console.log('                                             the rule', line(acct([...kept, ...sW])));
  // The same rule, each coin judged by another coin's strength. A coin that has just broken out is usually strong already, so
  // the rule keeps about 63% of the trades but a swapped run at the same cut only half, and averages of fewer trades
  // scatter more. The swapped cut is lower so both keep about as many (printed below).
  const rnd = rng(11), SWAP_CUT = 0.37;
  const names = [...bars.keys()], N = 300, res: number[] = [];
  let bothHalves = 0, nSwap = 0; const h0 = avg(half(kept, 0)), h1 = avg(half(kept, 1));
  for (let n = 0; n < N; n++) {
    const p = [...names]; for (let i = p.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [p[i], p[j]] = [p[j], p[i]]; }
    const other = new Map(names.map((a, i) => [a, r30.get(p[i])!]));
    const x = run(LONGS, (y) => healthy(y) && (other.get(y.a)!.get(y.t) ?? 0) > SWAP_CUT);
    res.push(avg(x)); nSwap += x.length; if (avg(half(x, 0)) >= h0 && avg(half(x, 1)) >= h1) bothHalves++;
  }
  res.sort((a, b) => a - b);
  console.log(`\n${N} runs with the strengths swapped between coins: middle ${f(res[N >> 1])}, best ${f(res[N - 1])}; ${res.filter((v) => v >= avg(kept)).length} matched the rule's ${f(avg(kept))}, ${bothHalves} did in both halves (${Math.round(nSwap / N)} trades a run, the rule ${kept.length}). Base account ${pc(base.ret)}.`);
}
