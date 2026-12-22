// Do the bot's rules hold up on prices nobody tuned them on? Every earlier test used the same two years (Dec 2024 on), and
// the two market pauses, the 6R target and the "strong coins" idea were all found there. This replays them, unchanged, on:
//   live    AXON's own coins, Nov 2020 (when ten could first be measured) to Dec 17 2024. 31 of the 40 existed by then, and
//           they are coins that lasted, so buying them looks better than it was.
//   others  the 40 most traded other Coinbase coins of June 2021, picked by that month's volume whatever became of them
//           (16 were later dropped by Coinbase), July 2021 to Dec 17 2024. Any earlier would be hindsight.
//   others-new  the same coins from Feb 5 2025: the tuned years, but coins nobody tuned on.
//   recent  AXON's coins from Feb 5 2025: the tuned years, for comparison only.
// Added after those four were read, to find out why they differ (no pass rule uses it):
//   all / all-new --top N   both sets of coins together, trading only the N most traded over the 30 days before each signal.
//           AXON's 40 were picked in Dec 2026 for being heavily traded then, so on earlier years they are partly hindsight:
//           coins that rallied are the ones still traded. This picks with what was known at the time.
//   fair-early / fair-old / fair-new   Binance's whole list since 2017, dead coins included (scripts/fetch-fair.ts): at any moment
//           only the 40 most traded over the 30 days before count, for the market reading and for trades. No hindsight in the
//           list at all. Late 2018, when ten could first be measured, to Jun 2020 (years no test here had used); Jul 2020 to
//           Dec 16 2024; Feb 5 2025 on. AXON also asks for a year of history and a Kraken future, which this cannot.
// Each group is replayed as if it were the bot's own list: the market reading comes from its own coins. The two old groups
// share the same years and mostly the same market reading, so passing in both is closer to one confirmation than two.
//
// Costs, entries and exits are the live ones (see improve-test.ts for what is and is not modelled). Funding was dearer in
// 2021 and small coins traded thinner, so each strategy and today's account are repeated with triple funding for buys and an
// extra 0.10% a round trip. The live bot stops trading for good once it is 25% below its peak: accounts here trade on, so the
// rules can be compared, and each line says when the bot would have stopped.
//
// Decided before any old-year result was seen (Dec 22 2026), judged on `live` and `others`:
//   1. The pause on buying in weak markets stays if the buys it holds back did worse than the ones it lets through in both
//      groups, and the account ends higher or with a smaller worst drop in both.
//   2. The pause on shorts in healthy markets: the same, the other way round.
//   3. "Only buy coins in the stronger half over 30 days" goes live if, in `live`, it beats today's average R in both
//      halves and for both strategies, the account ends above today's best tie order with a drop no more than 2 points
//      deeper, fewer than 1 in 20 runs with the strengths swapped between coins do as well, and `others` agrees in direction
//      (average R and account).
//   4. The 6R target stays unless 4R ends with more money and a smaller drop in both groups.
//   5. Any live strategy that loses money per trade in both groups, on the side of the market it trades today, is reported
//      as unproven.
//   6. The live bot also turns down a short when that coin is itself trending up (regime.ts: ADX over 22 and a rising
//      50-hour average). No earlier test replayed that, so their "today" had about twice the shorts the bot really takes.
//      The rule stays unless the shorts it refuses, in weak markets, made money in both groups and the account ends higher
//      without it, its worst drop no more than 2 points deeper, in both.
//   7. Bet sizes: the live bot cuts a strategy's bet by a quarter after a loss and raises it by a quarter after a win,
//      between 25% and 100% (adaptive.ts). That only balances out at about 56% wins, and these strategies win 35-45% by
//      design. A bot that adapts after every trade was asked for, so the rule stays in some form: "wins counted by size" (a
//      full loss still cuts a quarter, a win raises the bet by as much per R as a loss cuts it, same limits) replaces it if,
//      in both groups, the account ends higher and earns at least as much per point of worst drop. One version, not tuned.
//      Full bets and an unmoving small bet are printed for comparison.
// Decided after reading the first four groups but before any result on the fair lists:
//   8. "Half bets on buys outside the ten most traded coins" goes live if on each of the three fair lists the ten did better
//      per trade than the rest, and the account (full bets) earns more per point of worst drop with it on each of them and on
//      `live` and `recent` (when both lose money: loses no more, with no deeper a drop).
//   9. A live strategy that loses per trade on all three fair lists, on the side of the market it trades, goes back to
//      practice. One that loses on fair-early and fair-old only is reported as unproven outside the last two years.
//  10. The slow trend rule (slow-trend-test.ts) failed its own test. It gets one more look, unchanged, on the fair list and
//      beside today's bot at half size: it goes on only if it ends fair-early and fair-old in profit, and today's bot (moving
//      bets) plus the half-size slow rule earns more per point of worst drop than today's bot alone over the whole time and
//      in at least two of the three spans, without turning any span's profit into a loss.
// What came of it (Dec 22 2026):
//   1 the buy pause picked no better trades on either old group, though the account did better with it on both; kept, as a brake
//   2, 4, 6 stay as they are      3 failed on `others`, and on fair-new 14 of 200 swapped runs did as well      5, 9 none loses everywhere
//   7 failed on `others`          8 passed on all five lists, live since Dec 22 (volume-tilt.ts)      10 failed (one span of three)
//   In short: the live rules made money on the big coins and little or nothing beyond them, and 2025-26 flatters them.
//   AXON_HISTORY_DB=data/history-old.db bun scripts/fetch-history.ts --tf 1h --from 2020-07-01 --until 2024-12-17          (once)
//   AXON_HISTORY_DB=data/history-old.db bun scripts/fetch-history.ts --tf 1h --from 2020-07-01 --until 2026-12-22 --coins <OTHERS below>
//   bun scripts/fetch-fair.ts
//   nice bun scripts/old-years-test.ts live|others|others-new|recent|fair-early|fair-old|fair-new [--swaps]     (under a minute each; run them side by side)
import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Candle } from '../shared/types';
import { backtest, DEFAULT_BT, WINDOW, type SignalCache } from '../server/trading/backtest';
import { strategyById } from '../server/trading/strategies';
import { HISTORY_COINS } from '../server/trading/history';
import { adx, ema } from '../shared/indicators';
import { ADAPTIVE_RULES } from '../server/trading/adaptive';
import { OTHERS, SPLIT, fairPrices, oldPrices, segments, unsplit, type Fair } from './lib/old-prices';
import { account, LIVE_CAPS, type AccountTrade, type Sizer } from './lib/account';
import { rng } from './lib/rng';

const H = 3_600_000, DAY = 24 * H, CUT = 0.3, FUNDING_PER_H = 0.0001 / 8, RECENT = Date.UTC(2025, 1, 5);

const LONGS = ['breakout_week', 'momentum_24h'], SHORT = 'failed_breakout_1h';
const GROUP = process.argv[2] ?? 'live', SWAPS = process.argv.includes('--swaps');
if (!['live', 'others', 'others-new', 'recent', 'all', 'all-new', 'fair-early', 'fair-old', 'fair-new'].includes(GROUP)) throw new Error('say which group: live, others, others-new, recent, all, all-new, fair-early, fair-old or fair-new');
const FAIR = GROUP.startsWith('fair'), LIST = 40, BIG = 10;
const TOP = Number(process.argv[process.argv.indexOf('--top') + 1]) || 0;
const data = (f: string) => join(import.meta.dir, '..', 'data', f);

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
type Seg = { asset: string; b: Candle[]; up: Set<number> };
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

type Keep = (s: Seg, t: number) => boolean;
/** each coin's place by dollars traded over the last 30 days, updated daily */
const volRank = new Map<number, Map<Seg, number>>();
if (!fair) {
  const at = new Map<number, [Seg, number][]>();
  for (const s of segs) { let v = 0; const { b } = s; for (let i = 0; i < b.length; i++) { v += b[i].c * b[i].v; if (i >= 720) v -= b[i - 720].c * b[i - 720].v; if (i >= 719 && b[i].t % DAY === 0) { const e = at.get(b[i].t); if (e) e.push([s, v]); else at.set(b[i].t, [[s, v]]); } } }
  for (const [t, v] of at) volRank.set(t, new Map(v.sort((x, y) => y[1] - x[1]).map(([s], i) => [s, i + 1])));
}
const place = (s: Seg, t: number) => (fair ? fair.place(s.asset, t) : volRank.get(Math.floor(t / DAY) * DAY)?.get(s) ?? Infinity);

// ---- replay ----------------------------------------------------------------------------------------------------------
type T = AccountTrade & { id: string };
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
/** rr: another target for the same signals (the target is a multiple of the stop distance, before and after the cost floor) */
function run(ids: string[], keep0: Keep, rr?: number): T[] {
  const cap = TOP || (fair ? LIST : 0), keep: Keep = cap ? (s, t) => place(s, t) <= cap && keep0(s, t) : keep0;
  const out: T[] = [];
  for (const id of ids) for (const s of segs) {
    const p = params.get(id)!, k = rr ? rr / p.rr : 1;
    const sigs = sigsOf(id, s).map((x, i) => (x && keep(s, s.b[i].t) ? (k === 1 ? x : { ...x, target: x.ref + (x.target - x.ref) * k }) : null));
    for (const t of backtest(s.b, strategyById.get(id)!, p, { ...DEFAULT_BT, riskPct: 0.005, maxPositionPct: 0.5 }, 0, s.b.length, sigs).trades) {
      if (!t.risk) continue; // a trade still open at the end, or when its coin was dropped, counts at the last price
      const stopFrac = t.risk / (t.entry * t.qty);
      out.push({ id, asset: s.asset, entryT: t.entryT, exitT: t.exitT, stopFrac, r: t.pnl / t.risk - (t.side === 'short' ? 0 : (FUNDING_PER_H * (t.exitT - t.entryT)) / H / stopFrac) });
    }
  }
  return out;
}
const healthy: Keep = (_, t) => above50(t)! >= CUT, weak: Keep = (_, t) => above50(t)! < CUT, any: Keep = () => true;
/** the shorts the bot really takes: weak market, and the coin itself not trending up */
const live: Keep = (s, t) => weak(s, t) && !s.up.has(t), refused: Keep = (s, t) => weak(s, t) && s.up.has(t);

// ---- report ------------------------------------------------------------------------------------------------------------
const times = [...breadth].filter(([t]) => above50(t) !== null).map(([t]) => t);
const from = times.reduce((m, t) => Math.min(m, t), Infinity), to = times.reduce((m, t) => Math.max(m, t), 0), mid = (from + to) / 2;
const day = (t: number) => new Date(t).toISOString().slice(0, 10);
const avg = (x: T[]) => (x.length ? x.reduce((q, y) => q + y.r, 0) / x.length : 0);
const f = (x: number) => `${x >= 0 ? '+' : ''}${x.toFixed(3)}`, pc = (x: number) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
const half = (x: T[], h: 0 | 1) => x.filter((y) => (y.entryT < mid) === (h === 0));
const year = (t: number) => String(new Date(t).getUTCFullYear());
/** Runs of four weeks resampled, since coins move together and the market stays healthy or weak for weeks: a 90% range for the average, or for x's average less y's. */
function range(x: T[], y?: T[], n = 1500): [number, number] {
  const wk = new Map<number, number[]>();
  for (const [ts, o] of [[x, 0], [y ?? [], 2]] as const) for (const t of ts) { const w = Math.floor(t.entryT / (28 * DAY)), e = wk.get(w) ?? [0, 0, 0, 0]; e[o] += t.r; e[o + 1]++; wk.set(w, e); }
  const v = [...wk.values()], rnd = rng(7), out: number[] = [];
  for (let i = 0; i < n; i++) { const s = [0, 0, 0, 0]; for (let j = 0; j < v.length; j++) { const e = v[Math.floor(rnd() * v.length)]; for (let q = 0; q < 4; q++) s[q] += e[q]; } if (s[1] && (!y || s[3])) out.push(s[0] / s[1] - (y ? s[2] / s[3] : 0)); }
  out.sort((a, b) => a - b); return [out[Math.floor(out.length * 0.05)], out[Math.floor(out.length * 0.95)]];
}
const rg = (r: [number, number]) => `${f(r[0])} to ${f(r[1])}`;
const show = (name: string, x: T[]) => console.log(`  ${name.padEnd(44)}${String(x.length).padStart(5)} ${f(avg(x))} (90% range ${rg(range(x))}), halves ${f(avg(half(x, 0)))} / ${f(avg(half(x, 1)))}`);
const money = (name: string, x: T[], sizer?: () => Sizer, risk = LIVE_CAPS.risk) => { const r = account(x, { ...LIVE_CAPS, risk }, year, 21, sizer); console.log(`  ${name.padEnd(44)}${pc(r.ret)} (${pc(r.lo)} to ${pc(r.hi)}), worst drop ${(r.dd * 100).toFixed(1)}%, ${r.n} trades${sizer ? ` at ${(r.bet * 100).toFixed(0)}% bets` : ''}; ${Object.entries(r.by).map(([p, v]) => `${p} ${pc(v)}`).join(', ')}${r.halt ? ` | the bot would have STOPPED about ${day(r.halt.t)} at ${pc(r.halt.ret)} (${Math.round(r.halt.share * 100)}% of tie orders)` : ''}`); return r; };
/** dearer trading: extra cost per round trip and extra funding for longs */
const dearer = (x: T[]) => x.map((t) => ({ ...t, r: t.r - 0.001 / t.stopFrac - (t.id === SHORT ? 0 : (2 * FUNDING_PER_H * (t.exitT - t.entryT)) / H / t.stopFrac) }));

const nCoins = (t: number) => breadth.get(Math.round(t / H) * H)?.n ?? 0;
console.log(`${GROUP}${TOP ? `, the ${TOP} most traded at the time` : ''}: ${new Set(segs.map((s) => s.asset)).size} coins, ${day(from)} to ${day(to)} (split ${day(mid)}); coins measured: ${nCoins(from)} at the start, ${nCoins(mid)} midway, ${nCoins(to)} at the end; market healthy ${((times.filter((t) => above50(t)! >= CUT).length / times.length) * 100).toFixed(0)}% of the time`);
{ // what simply holding would have done
  const hold = (b: Candle[]) => { const w = b.filter((x) => x.t >= from && x.t <= to); let pk = 0, dd = 0; for (const x of w) { pk = Math.max(pk, x.c); dd = Math.max(dd, 1 - x.c / pk); } return w.length ? { r: w[w.length - 1].c / w[0].c - 1, dd } : null; };
  const db = new Database(data(['recent', 'others-new', 'all-new'].includes(GROUP) ? 'history.db' : 'history-old.db'), { readonly: true }); db.exec('PRAGMA busy_timeout=15000');
  const btc = hold(fair ? fair.hourly('BTC') : (db.query("SELECT t,o,h,l,c,v FROM bars WHERE asset='BTC' AND tf='1h' ORDER BY t").all() as Candle[])); db.close();
  if (btc) console.log(`  holding BTC over the same time: ${pc(btc.r)}, worst drop ${(btc.dd * 100).toFixed(1)}%`);
}
const buy = run(LONGS, healthy), held = run(LONGS, weak), allBuys = run(LONGS, any);
const sL = run([SHORT], live), sW = run([SHORT], weak), sH = run([SHORT], healthy), sAll = run([SHORT], any);

console.log('\nR a trade, after costs');
show('buys the pause lets through', buy); for (const id of LONGS) show(`  ${id}`, buy.filter((t) => t.id === id));
show('buys it holds back (weak market)', held); console.log(`  let through less held back: ${f(avg(buy) - avg(held))} (90% range ${rg(range(buy, held))})`);
show('shorts in weak markets', sW); show('  the ones the bot takes (coin not rising)', sL); show('  the ones it refuses (coin rising)', run([SHORT], refused)); show('shorts it holds back (healthy market)', sH); console.log(`  weak less healthy: ${f(avg(sW) - avg(sH))} (90% range ${rg(range(sW, sH))})`);

console.log('  dearer trading: ' + [...LONGS, SHORT].map((id) => `${id} ${f(avg(dearer((id === SHORT ? sL : buy).filter((t) => t.id === id))))}`).join(', '));

console.log('\nthe whole account');
money('buys only, no pause', allBuys); const base = money('buys only, with the pause', buy);
money('+ shorts always on', [...buy, ...sAll]); money('+ shorts in weak markets only', [...buy, ...sW]); money('  and only when the coin is not rising (today)', [...buy, ...sL]);
money('no pauses at all', [...allBuys, ...sAll]); money('today, dearer trading', dearer([...buy, ...sL]));

console.log('\nbet sizes');
/** adaptive-v1 as it runs live: each strategy's bet moves after every closed trade */
const adaptive = (): Sizer => { const m = new Map<string, number>(), key = (t: AccountTrade) => (t as T).id; return {
  at: (t) => m.get(key(t)) ?? 1,
  closed: (t) => m.set(key(t), Math.min(ADAPTIVE_RULES.max, Math.max(ADAPTIVE_RULES.min, (m.get(key(t)) ?? 1) * (t.r < 0 ? ADAPTIVE_RULES.onLoss : ADAPTIVE_RULES.onWin)))) }; };
/** the same, with a win counted by what it made: a strategy that breaks even in R keeps its bet */
const bySize = (): Sizer => { const m = new Map<string, number>(), key = (t: AccountTrade) => (t as T).id; return {
  at: (t) => m.get(key(t)) ?? 1,
  closed: (t) => m.set(key(t), Math.min(ADAPTIVE_RULES.max, Math.max(ADAPTIVE_RULES.min, (m.get(key(t)) ?? 1) * ADAPTIVE_RULES.onLoss ** -t.r))) }; };
const mix = [...buy, ...sL], A1 = money('bets move after every trade (live now)', mix, adaptive), C1 = money('the same, wins counted by size', mix, bySize), B1 = money('full bets', mix);
const flat = money('always the same bet, as small as the first line', mix, undefined, LIVE_CAPS.risk * A1.bet);
console.log(`  winning trades: ${((mix.filter((t) => t.r > 0).length / mix.length) * 100).toFixed(0)}%; return per point of worst drop: moving ${(A1.ret / A1.dd).toFixed(1)}, wins by size ${(C1.ret / C1.dd).toFixed(1)}, full ${(B1.ret / B1.dd).toFixed(1)}, same small bet ${(flat.ret / flat.dd).toFixed(1)}`);

console.log('\nthe target');
const four = run(LONGS, healthy, 4); show('buys with a 4R target', four); show('buys with the 6R target (today)', buy);
money('today with a 4R target', [...four, ...sL]);

console.log('\nonly buy coins in the stronger half over 30 days');
const strong: Keep = (s, t) => healthy(s, t) && (rank.get(s)!.get(t) ?? 0) >= 0.5;
const kept = run(LONGS, strong); show('the rule', kept); for (const id of LONGS) show(`  ${id}`, kept.filter((t) => t.id === id));
show('buys it refuses', run(LONGS, (s, t) => healthy(s, t) && (rank.get(s)!.get(t) ?? 0) < 0.5)); console.log(`  the rule less today: ${f(avg(kept) - avg(buy))} (90% range ${rg(range(kept, buy))})`);
const k0 = money('buys only, the rule', kept); money('the rule + the shorts the bot takes', [...kept, ...sL]);
const beats = ([0, 1] as const).every((h) => avg(half(kept, h)) > avg(half(buy, h))) && LONGS.every((id) => avg(kept.filter((t) => t.id === id)) > avg(buy.filter((t) => t.id === id)));
console.log(`  better in both halves and for both strategies: ${beats ? 'yes' : 'no'}; account above today's best tie order: ${k0.ret > base.hi ? 'yes' : 'no'}; drop no more than 2 points deeper: ${k0.dd <= base.dd + 0.02 ? 'yes' : 'no'}`);

console.log('\nhalf bets on buys outside the ten most traded coins');
{
  const top: Keep = (s, t) => healthy(s, t) && place(s, t) <= BIG, a = run(LONGS, top), b = run(LONGS, (s, t) => healthy(s, t) && place(s, t) > BIG), tilt = [...a, ...b.map((t) => ({ ...t, w: 0.5 })), ...sL];
  show('buys in the ten most traded', a); show('buys in the rest', b); console.log(`  ten less rest: ${f(avg(a) - avg(b))} (90% range ${rg(range(a, b))})`);
  const T1 = money('today with the tilt, full bets', tilt); money('today with the tilt, moving bets', tilt, adaptive);
  const better = T1.ret > 0 ? B1.ret <= 0 || T1.ret / T1.dd > B1.ret / B1.dd : T1.ret >= B1.ret && T1.dd <= B1.dd;
  console.log(`  return per point of worst drop: today ${(B1.ret / B1.dd).toFixed(2)}, tilted ${(T1.ret / T1.dd).toFixed(2)}; better: ${better ? 'yes' : 'no'}`);
}

const DUMP = process.argv[process.argv.indexOf('--daily') + 1]; // the account's growth on each day it closed trades, for scripts that add another strategy
if (process.argv.includes('--daily')) await Bun.write(DUMP, JSON.stringify(account(mix, LIVE_CAPS, day, 1, adaptive).by));

if (SWAPS) { // each coin judged by another coin's strength, at a cut that keeps about as many trades
  const rnd = rng(11), N = 200, res: number[] = []; let n = 0;
  const CUTS = [0.5, 0.45, 0.4, 0.35, 0.3, 0.25];
  const swapped = (cut: number) => { const p = [...segs]; for (let i = p.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [p[i], p[j]] = [p[j], p[i]]; } const at = new Map(segs.map((s, i) => [s, i]));
    // a partner not listed yet passes the turn to the next coin in the shuffled list, so nothing is decided by a coin flip
    return run(LONGS, (s, t) => { if (!healthy(s, t) || !rank.get(s)!.has(t)) return false; for (let q = at.get(s)!, c = 0; c < p.length; q = (q + 1) % p.length, c++) { const v = rank.get(p[q])!.get(t); if (v !== undefined) return v >= cut; } return false; }); };
  let cut = 0.5, best = Infinity; for (const c of CUTS) { const m = (swapped(c).length + swapped(c).length) / 2; if (Math.abs(m - kept.length) < best) { best = Math.abs(m - kept.length); cut = c; } }
  for (let k = 0; k < N; k++) { const x = swapped(cut); res.push(avg(x)); n += x.length; }
  res.sort((a, b) => a - b);
  console.log(`  ${N} runs with strengths swapped between coins (cut ${cut}, ${Math.round(n / N)} trades a run, the rule ${kept.length}): middle ${f(res[N >> 1])}, best ${f(res[N - 1])}; ${res.filter((v) => v >= avg(kept)).length} did as well as the rule's ${f(avg(kept))}`);
}
