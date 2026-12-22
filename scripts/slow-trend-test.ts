// Would a slow trend rule be a better earner than the bot's one-to-two-day trades? scripts/old-years-test.ts showed those
// make little on 2020-24 prices and lose on thinly traded coins. Holding a rising coin for weeks pays costs far less
// often and is the best-known rule for this market. One version, written down before any result of it was seen:
//
//   Every day at 00:00 UTC, for each coin and each of three look-backs (20, 50 and 100 daily closes): turn on when the
//   close is the highest of the look-back; turn off when the close falls under a stop that starts at the middle of the
//   look-back's highest and lowest close and only ever moves up. The share of the three that are on (0, 1/3, 2/3, 1) is
//   how much of the coin's slot is held.
//   Coins: the ten most traded by dollar volume over the last 30 days, as known that day. One already held is kept while
//   it stays in the top twenty. Ten slots of 10% each, smaller for wild coins: 10% x min(1, 60% / its yearly swing over
//   the last 60 days). Never more than the whole account, never short, no borrowing.
//   Orders fill at the next day's first price plus 0.03% slippage and the 0.05% taker fee; holding pays 0.01% funding
//   every 8 hours. A holding is only resized when it is over a fifth away from what it should be.
//   The account is marked every day, open losses included, which is harsher than the other research scripts.
//
// Decided before the first run (Dec 22 2026). Judged on both sets of coins together (AXON's 40 and the 40 most traded
// others of June 2021), in the old years (Jul 2021 to Dec 16 2024) and the recent ones (from Dec 17 2024). It goes on the bot
// as a paper strategy only if all of these hold:
//   A. it ends in profit in both spans
//   B. its worst drop is 25% or less in both
//   C. it returns more per point of worst drop than holding the same ten coins at the same sizes, and than holding BTC, in both
//      (where both lose, a smaller loss with no deeper a drop; the first run compared the ratios, with the same outcome)
//   D. fewer than 1 in 20 runs with the on/off days moved to other dates have as good a daily return for their swings
//      (Sharpe ratio), over the whole time
//   E. it still ends in profit over the whole time with look-backs halved or doubled, with five or twenty coins, and with
//      triple funding plus an extra 0.05% a side
//   F. on AXON's coins alone it also ends the old years in profit
//   nice bun scripts/slow-trend-test.ts          (a few seconds; needs data/history-old.db, see old-years-test.ts)
//
// Result (Dec 22 2026): A and B failed (-17.8% in the recent years, worst drop 30.7%), so it did not go on. A second look,
// unchanged, on every coin Binance has listed since 2018, dead ones included, and beside the bot's own replayed account
// (rule 10 in old-years-test.ts) failed too: with it at half size the bot earned more per point of worst drop in only one
// span of three. It made +363% from 2018 (Sharpe 0.85), and an independent rewrite matched, but half of that growth came
// from Oct 2020 to May 2021, it has lost about 10% since Dec 17 2024, and it would have tripped the bot's 25% stop in
// December 2022. It earns in big rallies and is flat to slightly down between them.
//   for g in early old new: bun scripts/old-years-test.ts fair-$g --daily <folder>/daily-fair-$g.json
//   nice bun scripts/slow-trend-test.ts fair <folder>
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { HISTORY_COINS } from '../server/trading/history';
import { EXEC, SLIPPAGE_BPS } from '../server/trading/exec-config';
import { OTHERS, SPLIT, fairPrices, oldPrices, segments, unsplit } from './lib/old-prices';
import { rng } from './lib/rng';

const DAY = 86_400_000, day = (t: number) => new Date(t).toISOString().slice(0, 10), pc = (x: number) => `${x >= 0 ? '+' : ''}${(100 * x).toFixed(1)}%`;
const FROM = Date.UTC(2021, 6, 1);
type Coin = { asset: string; d0: number; o: number[]; c: number[]; v: number[]; vol: number[]; dv: number[] }; // one entry per day from day number d0
type Rule = { looks: number[]; top: number; fee: number; funding: number; on?: 'always'; shift?: number };
const LIVE: Rule = { looks: [20, 50, 100], top: 10, fee: EXEC.takerFee + SLIPPAGE_BPS / 1e4, funding: 0.0003 };

/** A coin's days from its bars (hourly or daily); a day with no trades repeats the last price. */
function coin(asset: string, seg: { t: number; o: number; c: number; v: number }[]): Coin {
  const d0 = Math.ceil(seg[0].t / DAY), end = Math.floor(seg[seg.length - 1].t / DAY), n = end - d0 + 1;
  const x: Coin = { asset, d0, o: Array(n).fill(0), c: Array(n).fill(0), v: Array(n).fill(0), vol: Array(n).fill(NaN), dv: Array(n).fill(0) };
  for (const b of seg) { const i = Math.floor(b.t / DAY) - d0; if (i < 0) continue; if (!x.o[i]) x.o[i] = b.o; x.c[i] = b.c; x.v[i] += b.c * b.v; }
  for (let i = 1; i < n; i++) if (!x.c[i]) x.o[i] = x.c[i] = x.c[i - 1];
  for (let i = 0; i < n; i++) {
    if (i >= 29) for (let k = i - 29; k <= i; k++) x.dv[i] += x.v[k];
    if (i >= 60) { let s = 0, q = 0; for (let k = i - 59; k <= i; k++) { const r = Math.log(x.c[k] / x.c[k - 1]); s += r; q += r * r; } x.vol[i] = Math.sqrt(Math.max(0, q / 60 - (s / 60) ** 2) * 365); }
  }
  return x;
}
const coins = (names: string[]) => [...oldPrices(names)].flatMap(([asset, rows]) => segments(rows).map((seg) => coin(asset, seg)));
/** Every coin on Binance: its daily bars, cut where it was off the exchange for over a week or came back re-issued. */
const fairCoins = () => [...fairPrices(0, 0).daily].flatMap(([asset, rows]) => unsplit(rows, DAY).flatMap((u) => {
  const out: (typeof u)[] = []; let a = 0;
  for (let i = 1; i <= u.length; i++) if (i === u.length || u[i].t - u[i - 1].t > 7 * DAY) { if (i - a > 60) out.push(u.slice(a, i)); a = i; }
  return out.map((seg) => coin(asset, seg));
}));
/** For each day, the share of the look-backs that are on after that day's close. */
function onShare(x: Coin, looks: number[]): Float64Array {
  const out = new Float64Array(x.c.length);
  for (const n of looks) {
    let stop: number | null = null;
    for (let i = n - 1; i < x.c.length; i++) {
      let hi = 0, lo = Infinity;
      for (let k = i - n + 1; k <= i; k++) { hi = Math.max(hi, x.c[k]); lo = Math.min(lo, x.c[k]); }
      const mid = (hi + lo) / 2;
      if (stop === null) { if (x.c[i] >= hi) stop = mid; }
      else { stop = Math.max(stop, mid); if (x.c[i] < stop) stop = null; }
      if (stop !== null) out[i] += 1 / looks.length;
    }
  }
  return out;
}
type Curve = { t: number; e: number }[];
type Run = { curve: Curve; trades: number; gross: number };
function run(cs: Coin[], rule: Rule, from: number, to: number, shares?: Float64Array[]): Run {
  const on = shares ?? cs.map((x) => onShare(x, rule.looks));
  const a = Math.floor(from / DAY), z = Math.floor(to / DAY), qty = new Float64Array(cs.length), want = new Float64Array(cs.length);
  let cash = 1, trades = 0, grossSum = 0; const curve: Curve = [];
  const at = (x: Coin, i: number, d: number) => x[i ? 'c' : 'o'][d - x.d0];
  for (let d = a; d <= z; d++) {
    // at today's first price: fill what yesterday's close asked for
    let eq = cash;
    cs.forEach((x, i) => { if (qty[i]) { const k = d - x.d0; eq += qty[i] * (k < x.c.length ? x.o[k] : x.c[x.c.length - 1]); } });
    cs.forEach((x, i) => {
      const k = d - x.d0;
      if (k < 0 || (!qty[i] && !want[i])) return;
      const gone = k >= x.c.length, px = gone ? x.c[x.c.length - 1] : at(x, 0, d), now = qty[i] * px, goal = gone ? 0 : want[i] * eq;
      if (goal > 0 && now > 0 && Math.abs(goal - now) <= 0.2 * Math.max(goal, now)) return;
      if (goal === now) return;
      cash -= goal - now + Math.abs(goal - now) * rule.fee; qty[i] = goal / px; trades++;
    });
    // today's close: mark, pay funding, decide for tomorrow
    let held = 0;
    cs.forEach((x, i) => { if (qty[i]) held += qty[i] * at(x, 1, Math.min(d, x.d0 + x.c.length - 1)); });
    cash -= held * rule.funding; curve.push({ t: d * DAY, e: cash + held }); grossSum += held / (cash + held);
    const rank = new Map(cs.map((x, i) => [i, d >= x.d0 && d < x.d0 + x.c.length ? x.dv[d - x.d0] : 0] as const).filter(([, v]) => v > 0).sort((p, q) => q[1] - p[1]).map(([i], r) => [i, r + 1]));
    let sum = 0;
    cs.forEach((x, i) => {
      const k = d - x.d0, r = rank.get(i) ?? Infinity; want[i] = 0;
      if (k < 60 || k >= x.c.length || !(r <= rule.top || (qty[i] > 0 && r <= 2 * rule.top))) return;
      const n = x.c.length, s = rule.on === 'always' ? 1 : on[i][rule.shift ? (k + rule.shift) % n : k];
      want[i] = (s / rule.top) * Math.min(1, 0.6 / x.vol[k]); sum += want[i];
    });
    if (sum > 1) for (let i = 0; i < want.length; i++) want[i] /= sum;
  }
  return { curve, trades, gross: grossSum / curve.length };
}
function stats(c: Curve, from = -Infinity, to = Infinity) {
  const i0 = c.findIndex((p) => p.t >= from), x = c.filter((p) => p.t >= from && p.t <= to), base = i0 > 0 ? c[i0 - 1].e : 1;
  let peak = base, dd = 0, prev = base, s = 0, q = 0;
  for (const p of x) { peak = Math.max(peak, p.e); dd = Math.max(dd, 1 - p.e / peak); const r = p.e / prev - 1; s += r; q += r * r; prev = p.e; }
  const m = s / x.length, sd = Math.sqrt(q / x.length - m * m), ret = prev / base - 1;
  return { ret, dd, sharpe: sd ? (m / sd) * Math.sqrt(365) : 0, per: dd ? ret / dd : 0 };
}
const btcCurve = (cs: Coin[], from: number): Curve => { const x = cs.find((k) => k.asset === 'BTC')!, a = Math.floor(from / DAY) - x.d0; return x.c.slice(a).map((c, i) => ({ t: (x.d0 + a + i) * DAY, e: c / x.o[a] })); };
const years = (c: Curve) => [...new Set(c.map((p) => day(p.t).slice(0, 4)))].map((y) => `${y} ${pc(stats(c, Date.parse(`${y}-01-01`), Date.parse(`${y}-12-31`)).ret)}`).join(', ');
const END = Date.now();
const line = (name: string, c: Curve, extra = '') => {
  const f = (s: ReturnType<typeof stats>) => `${pc(s.ret).padStart(8)} drop ${(100 * s.dd).toFixed(1).padStart(4)}% (${s.per.toFixed(1)} per point, Sharpe ${s.sharpe.toFixed(2)})`;
  console.log(`  ${name.padEnd(44)} old ${f(stats(c, -Infinity, SPLIT - 1))} | recent ${f(stats(c, SPLIT))} | all ${f(stats(c))}${extra}`);
};

if (process.argv[2] === 'fair') {
  const cs = fairCoins(), A0 = Date.UTC(2018, 0, 1), Z = Math.max(...cs.map((x) => (x.d0 + x.c.length - 1) * DAY)), shares = cs.map((x) => onShare(x, LIVE.looks));
  const slow = run(cs, LIVE, A0, Z, shares), folder = process.argv[3];
  const show = (n: string, c: Curve) => { console.log(n); for (const [k, a, z] of [['2018 to Jun 2020', A0, Date.UTC(2020, 5, 30)], ['Jul 2020 to Dec 2024', Date.UTC(2020, 6, 1), SPLIT - 1], ['Dec 17 2024 on', SPLIT, Z], ['Feb 5 2025 on', Date.UTC(2025, 1, 5), Z], ['all of it', A0, Z]] as const) { const s = stats(c, a, z); console.log(`   ${k.padEnd(22)}${pc(s.ret).padStart(8)}, worst drop ${(100 * s.dd).toFixed(1)}%, ${s.per.toFixed(2)} per point, Sharpe ${s.sharpe.toFixed(2)}`); } };
  show(`slow trend, the ten most traded of ${new Set(cs.map((x) => x.asset)).size} coins (${slow.trades} orders, ${Math.round(100 * slow.gross)}% invested)`, slow.curve); console.log('   ' + years(slow.curve));
  show('dearer: triple funding, 0.05% more a side', run(cs, { ...LIVE, fee: LIVE.fee + 0.0005, funding: 3 * LIVE.funding }, A0, Z, shares).curve);
  show('the same ten, always held', run(cs, { ...LIVE, on: 'always' }, A0, Z).curve);
  if (folder) {
    const fast: Record<string, number> = Object.assign({}, ...['early', 'old', 'new'].map((g) => JSON.parse(readFileSync(join(folder, `daily-fair-${g}.json`), 'utf8'))));
    /** the bot's results on the day they are booked, plus w times the slow rule's day */
    const mix = (w: number) => { let e = 1, p = 1; return slow.curve.map((x) => { const r = x.e / p - 1; p = x.e; e *= 1 + (fast[day(x.t)] ?? 0) + w * r; return { t: x.t, e }; }); };
    show("today's bot, moving bets", mix(0)); show('the bot plus the slow rule at half size', mix(0.5));
  }
  process.exit(0);
}

const both = coins([...HISTORY_COINS, ...OTHERS]), axon = both.filter((x) => HISTORY_COINS.includes(x.asset)), others = both.filter((x) => OTHERS.includes(x.asset));
const last = Math.max(...both.map((x) => (x.d0 + x.c.length - 1) * DAY)), to = Math.min(END, last);
console.log(`${new Set(both.map((x) => x.asset)).size} coins, ${day(FROM)} to ${day(to)}; old years end ${day(SPLIT - 1)}\n`);
const main = run(both, LIVE, FROM, to), hold = run(both, { ...LIVE, on: 'always' }, FROM, to), btc = btcCurve(both, FROM);
line('slow trend, ten most traded', main.curve, ` | ${main.trades} orders, ${Math.round(100 * main.gross)}% invested on average`);
console.log(`    by year: ${years(main.curve)}`);
line('the same ten, always held', hold.curve); line('holding BTC', btc);
console.log('\nneighbours');
const near: [string, Curve][] = ([['look-backs halved (10, 25, 50)', { looks: [10, 25, 50] }], ['look-backs doubled (40, 100, 200)', { looks: [40, 100, 200] }], ['five coins', { top: 5 }], ['twenty coins', { top: 20 }],
  ['dearer: triple funding, 0.05% more a side', { fee: LIVE.fee + 0.0005, funding: 3 * LIVE.funding }]] as [string, Partial<Rule>][]).map(([n, x]) => [n, run(both, { ...LIVE, ...x }, FROM, to).curve]);
for (const [n, c] of near) line(n, c);
console.log('\none set of coins at a time');
const ax = run(axon, LIVE, Date.UTC(2020, 9, 1), to).curve; line("AXON's coins, from Oct 2020", ax); console.log(`    by year: ${years(ax)}`);
line('the others', run(others, LIVE, FROM, to).curve);
const rnd = rng(20261222), shares = both.map((x) => onShare(x, LIVE.looks)), N = 200, real = stats(main.curve);
const moved = Array.from({ length: N }, () => stats(run(both, { ...LIVE, shift: 60 + Math.floor(rnd() * 1800) }, FROM, to, shares).curve));
const beat = moved.filter((s) => s.sharpe >= real.sharpe).length, md = (v: number[]) => [...v].sort((a, b) => a - b)[v.length >> 1];
console.log(`\n${N} runs with the on/off days moved to other dates: middle ${pc(md(moved.map((s) => s.ret)))}, Sharpe ${md(moved.map((s) => s.sharpe)).toFixed(2)}, best Sharpe ${Math.max(...moved.map((s) => s.sharpe)).toFixed(2)}; ${beat} as good as the rule's ${real.sharpe.toFixed(2)}`);

const o = stats(main.curve, -Infinity, SPLIT - 1), r = stats(main.curve, SPLIT), ho = stats(hold.curve, -Infinity, SPLIT - 1), hr = stats(hold.curve, SPLIT), bo = stats(btc, -Infinity, SPLIT - 1), br = stats(btc, SPLIT);
const pass: [string, boolean][] = [['A profit in both spans', o.ret > 0 && r.ret > 0], ['B worst drop 25% or less in both', o.dd <= 0.25 && r.dd <= 0.25],
  ['C more per point of drop than holding, in both', ([[o, ho], [o, bo], [r, hr], [r, br]] as const).every(([a, b]) => (a.ret > 0 ? b.ret <= 0 || a.per > b.per : a.ret >= b.ret && a.dd <= b.dd))], ['D beats moved dates', beat < N / 20], ['E neighbours in profit', near.every(([, c]) => stats(c).ret > 0)], ["F AXON's coins in profit, old years", stats(ax, -Infinity, SPLIT - 1).ret > 0]];
console.log('\n' + pass.map(([n, ok]) => `${ok ? 'pass' : 'FAIL'}  ${n}`).join('\n'));
