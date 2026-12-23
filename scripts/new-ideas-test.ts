// Four ideas for AXON that no earlier test had tried, on prices and coins with no hindsight in the list (old-years-test.ts).
// Everything above "Results" was written on Dec 23 2026 before the funding data was fetched or any of this was run. Four
// ideas were tried at once, so a lucky-looking result has to clear a higher bar than if there had been one. Two reviewers then
// read the code, still before any run; the marks did not change, and the lines marked (review) were added.
//
//   A. Hold longer. The live buys are weekly breakouts and strong days, but a trade that is flat or losing after 48 hours is
//      closed (a winner may run to three times that). Nobody had tested the 48. The candidate is one week (168 hours); 96 is
//      run beside it to see whether the effect grows smoothly. Goes live if, against 48 hours:
//        A1 the average buy earns more R on each of the three fair lists, and the 90% range of the difference is above zero on two
//        A2 the whole account (moving bets, half bets outside the ten, the shorts) returns more per point of worst drop on each
//           of the three fair lists and on `recent`, and does not end more than a tenth lower on any of them
//        A3 96 hours is also better than 48 on that measure on at least two fair lists
//      (review) funding as really paid, flat 0.01% per 8 hours for buys where there is no record.
//   B. Skip crowded buys. When everyone is already long, longs pay shorts to stay in. The rule: no buy when the coin's funding
//      over the last 24 hours came to more than 0.09% (three times the usual 0.03% a day). Goes live if:
//        B1 on fair-old and fair-new, with the funding really paid charged to every trade, the buys it skips lost money on
//           average and did worse than the ones it keeps
//        B2 the account returns more per point of worst drop with it on both, and on `recent`
//        B3 fewer than 1 in 100 runs with funding histories swapped between coins show as big a gap, the two lists together
//      (review) a list with fewer than 30 skipped buys counts as not tested, neither for nor against. Counting signals showed
//      crowded ones are plentiful on fair-old (2021) and rare since 2025, so a pass would rest on fair-old.
//   C. Collect funding. Own a coin and short its future in the same amount: the price no longer matters and longs pay you to
//      hold it. Its own pot of ten slots over the ten most traded coins with a future. Two thirds of a slot buys the coin, a
//      third backs the short. In when the last 7 days paid at least 0.024% a day (8.8% a year), out under 0.006% (2.2% a
//      year), when the coin leaves the twenty most traded, or when the future ends. Checked once a day at midnight UTC.
//      0.30% of the position to open and again to close (0.25% for the coin, 0.05% for the future). (review) The shorts share
//      the whole pot's margin; the days on which a slot's own third would have been used up are counted. Goes on if:
//        C1 it makes money after costs in each span: Feb 2020 to Jun 2022, Jul 2022 to Dec 16 2024, Dec 17 2024 on
//        C2 it still makes money in the last span with all trading costs doubled
//        C3 at least 5% a year over the whole time (roughly what cash pays with no risk at all), worst drop under 5%
//        C4 the same holds without its best coin (C1)
//        C5 beside the bot at half size, the two return more per point of worst drop than the bot alone in two of three spans
//   D. Strong against weak. Every Monday buy the 6 strongest and short the 6 weakest of the 30 most traded coins by their last
//      28 days, half the pot on each side, less of the wilder coins (by 30-day swings). It should not care where the market
//      goes. 0.08% a side, real funding where there is a future, else buys pay 0.01% per 8 hours and shorts get nothing. (review)
//      Flat on a Monday with fewer than 18 coins that qualify, which is all of them before Aug 27 2018. Goes on if:
//        D1 it makes money in each span: 2018 to Jun 2020, Jul 2020 to Dec 16 2024, Dec 17 2024 on
//        D2 it still makes money in the last span with costs doubled
//        D3 Sharpe of 0.7 or more over the whole time, worst drop under 20%
//        D4 D1 holds without its best coin
//        D5 as C5
//        D6 fewer than 1 in 100 runs with the coins' strengths shuffled every week have as good a Sharpe
//           ((review) both before fees, since shuffling trades more)
//   A and B change the bot. C and D would be separate paper pots, and only if they pass.
//
//   bun scripts/fetch-funding.ts                                                             (once, a few minutes)
//   nice bun scripts/new-ideas-test.ts fair-early|fair-old|fair-new|recent|live [--daily <folder>]          (A and B; side by side)
//   nice bun scripts/new-ideas-test.ts swaps <A folder>  |  carry <folder>  |  spread <folder>                (B3; C; D)
//
// Results (Dec 23 2026, one run, nothing changed afterwards; two reviewers rebuilt the numbers with their own code). None of the
// four went on the bot.
//   A fails. A week beat 48 hours before 2025 (+0.109 and +0.118 R a buy on fair-early and fair-old) and lost to it since
//     (-0.043 on fair-new, level on recent; the account made less per point of drop on both). No single coin or month explains
//     it. 96 hours did better on all three fair lists, but nearly all of that is before 2025: +0.005 R on fair-new (90% range
//     -0.095 to +0.098), and worse per point of drop on recent. It was not the candidate, so it stays a question for new trades.
//     (The header is wrong that nobody had tried another timer: the weekly breakout's own settings search includes 168 hours.)
//   B is not proven. On fair-old the account went from -0.5% to +7.8% with a smaller drop, and none of 1,000 swapped histories
//     showed as big a gap. But fair-new and recent had 12 and 11 skipped buys, so B1 and B2 could not be tested there; the 90%
//     range of the gap includes zero (-0.090 to +0.319); on the bot's own coins from 2020 to 2024, 151 of 1,000 swapped
//     histories did as well. The skipped average also counts 282 trades the bot would never have made: among buys really made
//     the gap is 0.090 R, not 0.124, and more than half of it is the funding bill itself. The line was set on Binance's rates
//     and the bot reads Kraken's, which agree only roughly (correlation 0.78 over Nov 2026).
//   C fails C1, C2 and C4. +17.5% a year to Jun 2022, +4.1% to Dec 2024, -0.1% since: 2.4% of funding against 2.6% of costs in
//     two years. Even with no costs it would have made 1.3% a year since Dec 2024.
//   D fails D2 to D5. Worst drop 43.6% against a limit of 20% (38% or more whichever weekday it trades), Sharpe 0.61, +2.6%
//     since Dec 2024 and -17.5% over that time without its best coin.
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import type { Candle } from '../shared/types';
import { account, LIVE_CAPS } from './lib/account';
import { SPLIT, fairPrices, unsplit } from './lib/old-prices';
import { adaptive, avg, BIG, data, DAY, GROUPS, H, LONGS, range, RECENT, replay, SHORT, type Keep, type T } from './lib/replay';
import { rng } from './lib/rng';

const MODE = process.argv[2] ?? '', FOLDER = process.argv[MODE === 'swaps' || MODE === 'carry' || MODE === 'spread' ? 3 : process.argv.indexOf('--daily') + 1] ?? '';
const CROWDED = 0.0009, HOLD = 168;
const f = (x: number | undefined) => (x === undefined ? 'n/a' : `${x >= 0 ? '+' : ''}${x.toFixed(3)}`), pc = (x: number) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`, day = (t: number) => new Date(t).toISOString().slice(0, 10);
const yes = (b: boolean) => (b ? 'yes' : 'NO');

// ---- funding ---------------------------------------------------------------------------------------------------------
if (!existsSync(data('history-funding.db'))) throw new Error('run scripts/fetch-funding.ts first');
const fdb = new Database(data('history-funding.db'), { readonly: true }); fdb.exec('PRAGMA busy_timeout=15000');
type Pay = { t: number[]; sum: number[] };
const pays = new Map<string, Pay>();
for (const r of fdb.query('SELECT asset,t,rate FROM funding ORDER BY asset,t').all() as { asset: string; t: number; rate: number }[]) {
  let p = pays.get(r.asset); if (!p) pays.set(r.asset, (p = { t: [], sum: [0] }));
  p.t.push(r.t); p.sum.push(p.sum[p.sum.length - 1] + r.rate);
}
/** how many payments fell at or before t */
const upto = (p: Pay, t: number) => { let a = 0, b = p.t.length; while (a < b) { const m = (a + b) >> 1; if (p.t[m] <= t) a = m + 1; else b = m; } return a; };
/** Funding paid in (from, to], as a share of the position; null when the record has a hole of over 9 hours in it. */
function paid(asset: string, from: number, to: number): number | null {
  const p = pays.get(asset); if (!p) return null;
  const a = upto(p, from), b = upto(p, to);
  let last = a ? p.t[a - 1] : -Infinity; if (from - last > 9 * H) return null;
  for (let i = a; i < b; i++) { if (p.t[i] - last > 9 * H) return null; last = p.t[i]; }
  return to - last > 9 * H ? null : p.sum[b] - p.sum[a];
}

if (GROUPS.includes(MODE)) {
  const g = replay(MODE), { healthy, live, place, run } = g;
  // a signal bar opens at t and closes an hour later: that is when the buy is decided, and the payment due then is known
  const crowd = (asset: string, t: number) => paid(asset, t + H - DAY, t + H);
  /** real funding where the record has it: buys pay it, shorts receive it (entry and exit bars are named by their opening time) */
  const real = (asset: string, a: number, z: number, short: boolean) => { const p = paid(asset, a, z); return p === null ? null : short ? -p : p; };
  const bot = (buys: T[], shorts: T[], at: (asset: string, t: number) => number) => [...buys.map((t) => ({ ...t, w: at(t.asset, t.entryT) <= BIG ? 1 : 0.5 })), ...shorts];
  const segOf = new Map<string, typeof g.segs>(); for (const s of g.segs) segOf.set(s.asset, [...(segOf.get(s.asset) ?? []), s]);
  // the signal is the bar before the entry; the place changes once a day, so ask for that bar
  const at = (asset: string, t: number) => Math.min(...segOf.get(asset)!.map((s) => (s.b[0].t <= t && s.b[s.b.length - 1].t >= t ? place(s, t - H) : Infinity)));
  // coins that signal in the same hour go in an order drawn from the trade itself, so leaving one out does not reshuffle the rest
  const hash = (s: string) => { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return h >>> 0; };
  const med = (v: number[]) => [...v].sort((p, q) => p - q)[v.length >> 1];
  const total = (x: T[]) => { const v = Array.from({ length: 41 }, (_, k) => account(x.map((t) => ({ ...t, entryT: t.entryT - rng(hash(`${t.asset}|${t.id}|${t.entryT}|${k}`))() * 60_000 })), LIVE_CAPS, undefined, 1, adaptive)); const r = v.map((y) => y.ret); return { ret: med(r), lo: Math.min(...r), hi: Math.max(...r), dd: med(v.map((y) => y.dd)), n: med(v.map((y) => y.n)) }; };
  const money = (name: string, x: T[]) => { const r = total(x); console.log(`  ${name.padEnd(46)}${pc(r.ret).padStart(8)} (${pc(r.lo)} to ${pc(r.hi)}), worst drop ${(r.dd * 100).toFixed(1)}%, ${(r.ret / r.dd).toFixed(2)} per point, ${r.n} trades`); return r; };
  const show = (name: string, x: T[]) => console.log(`  ${name.padEnd(46)}${String(x.length).padStart(5)} ${f(avg(x))} (90% range ${range(x).map(f).join(' to ')})`);
  const better = (a: { ret: number; dd: number }, b: { ret: number; dd: number }) => (a.ret > 0 ? b.ret <= 0 || a.ret / a.dd > b.ret / b.dd : a.ret >= b.ret && a.dd <= b.dd);
  console.log(`${MODE}: ${day(g.from)} to ${day(g.to)}`);

  const buy = run(LONGS, healthy), every = run(LONGS, healthy, { funding: real }), rs = run([SHORT], live, { funding: real });
  if (process.argv.includes('--daily')) {
    await Bun.write(join(FOLDER, `bot-${MODE}.json`), JSON.stringify(account(bot(every, rs, at), LIVE_CAPS, day, 41, adaptive).by));
    await Bun.write(join(FOLDER, `buys-${MODE}.json`), JSON.stringify(every.map((t) => ({ asset: t.asset, t: t.entryT - H, r: t.r }))));
  }
  console.log('\nA. hold longer (funding as really paid, flat where there is no record)');
  const by = new Map<number, { x: T[]; m: ReturnType<typeof money> }>();
  for (const h of [48, 96, HOLD]) {
    const x = h === 48 ? every : run(LONGS, healthy, { maxBars: h, funding: real }); show(`buys with a ${h}-hour timer`, x);
    console.log(`    ended by: ${['stop', 'stop_gap', 'target', 'profit_lock', 'time_stop', 'end_of_data'].map((q) => `${q} ${x.filter((t) => t.reason === q).length}`).join(', ')}; open ${(x.reduce((s, t) => s + (t.exitT - t.entryT), 0) / H / x.length).toFixed(0)} h on average`);
    by.set(h, { x, m: money('  the whole bot', bot(x, rs, at)) });
  }
  const a = by.get(48)!, b = by.get(HOLD)!, c = by.get(96)!, d = range(b.x, a.x);
  console.log(`  A1 one week less 48 hours: ${f(avg(b.x) - avg(a.x))} (90% range ${d.map(f).join(' to ')}); better ${yes(avg(b.x) > avg(a.x))}, range above zero ${yes(d[0] > 0)}\n  A2 more per point of drop: ${yes(better(b.m, a.m))}; not a tenth lower: ${yes(1 + b.m.ret >= 0.9 * (1 + a.m.ret))}\n  A3 96 hours better too: ${yes(better(c.m, a.m))}`);

  console.log('\nB. skip crowded buys (funding as really paid)');
  const over: Keep = (s, t) => (crowd(s.asset, t) ?? 0) > CROWDED;
  const keep = run(LONGS, (s, t) => healthy(s, t) && !over(s, t), { funding: real }), skip = run(LONGS, (s, t) => healthy(s, t) && over(s, t), { funding: real });
  console.log(`  buys whose coin had a funding record: ${every.filter((t) => crowd(t.asset, t.entryT - H) !== null).length} of ${every.length}`);
  show('all buys, flat funding (as before)', buy); show('all buys, real funding', every); show('shorts, real funding', rs); show('buys it keeps', keep); show('buys it skips', skip);
  console.log(`  skipped: ${skip.length} buys, ${new Set(skip.map((t) => t.asset)).size} coins, ${new Set(skip.map((t) => Math.floor(t.entryT / DAY))).size} days${skip.length < 30 ? ': too few, NOT TESTED here' : ''}`);
  const e = range(keep, skip); console.log(`  kept less skipped: ${f(avg(keep) - avg(skip))} (90% range ${e.map(f).join(' to ')})`);
  const m0 = money('  the whole bot, real funding', bot(every, rs, at)), m1 = money('  the whole bot with the rule', bot(keep, rs, at));
  console.log(`  B1 skipped buys lost money: ${yes(avg(skip) < 0)}, and did worse: ${yes(avg(skip) < avg(keep))}\n  B2 more per point of drop: ${yes(better(m1, m0))}`);
  process.exit(0);
}

if (MODE === 'swaps') { // B3: every coin judged by another coin's funding history
  const buys = ['fair-old', 'fair-new'].map((g) => JSON.parse(readFileSync(join(FOLDER, `buys-${g}.json`), 'utf8')) as { asset: string; t: number; r: number }[]);
  const names = [...pays.keys()], rnd = rng(23);
  const gap = (who: (a: string, t: number) => string | null) => { let ks = 0, kn = 0, ss = 0, sn = 0; for (const x of buys.flat()) { const w = who(x.asset, x.t), c = w === null ? null : paid(w, x.t + H - DAY, x.t + H); if ((c ?? 0) > CROWDED) { ss += x.r; sn++; } else { ks += x.r; kn++; } } return { g: ks / kn - ss / Math.max(1, sn), sn }; };
  const mine = gap((x) => x), out: { g: number; sn: number }[] = [];
  for (let k = 0; k < 1000; k++) {
    const p = [...names]; for (let i = p.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [p[i], p[j]] = [p[j], p[i]]; } const ix = new Map(p.map((x, i) => [x, i]));
    out.push(gap((a, t) => { const i = ix.get(a); if (i === undefined || paid(a, t + H - DAY, t + H) === null) return null; // no record of its own: never judged, as in the rule
       for (let q = 1; q <= p.length; q++) { const w = p[(i + q) % p.length]; if (paid(w, t + H - DAY, t + H) !== null) return w; } return null; }));
  }
  const n = out.filter((x) => x.g >= mine.g).length;
  console.log(`B3 kept less skipped ${f(mine.g)} with ${mine.sn} skipped; swapped runs skip ${Math.round(out.reduce((s, x) => s + x.sn, 0) / out.length)} on average, ${n} of 1000 show as big a gap: ${yes(n < 10)}`);
  process.exit(0);
}

// ---- the two separate pots, day by day ---------------------------------------------------------------------------------
type Point = { t: number; e: number };
const Q0 = Date.UTC(2020, 6, 1);
function stats(c: Point[], a: number, z: number) { // from the pot's worth at midnight a to midnight z
  const w = c.filter((x) => x.t >= a && x.t <= z), r = w.slice(1).map((x, i) => x.e / w[i].e - 1), m = r.reduce((s, x) => s + x, 0) / r.length, sd = Math.sqrt(r.reduce((s, x) => s + (x - m) ** 2, 0) / r.length);
  let pk = 0, dd = 0; for (const x of w) { pk = Math.max(pk, x.e); dd = Math.max(dd, 1 - x.e / pk); }
  const ret = w[w.length - 1].e / w[0].e - 1; return { ret, dd, sharpe: sd ? (m / sd) * Math.sqrt(365) : 0, yearly: (1 + ret) ** (365 / r.length) - 1 };
}
const line = (n: string, s: ReturnType<typeof stats>) => console.log(`  ${n.padEnd(34)}${pc(s.ret).padStart(8)} (${pc(s.yearly)} a year), worst drop ${(s.dd * 100).toFixed(1)}%, ${(s.ret / s.dd).toFixed(2)} per point, Sharpe ${s.sharpe.toFixed(2)}`);
/** the bot's booked growth by day from the A and B runs; nothing is known between Dec 17 2024 and Feb 5 2025 */
const botDays = () => Object.assign({}, ...['fair-early', 'fair-old', 'fair-new'].map((g) => JSON.parse(readFileSync(join(FOLDER, `bot-${g}.json`), 'utf8')))) as Record<string, number>;
const BOT = botDays(); // read first, so a missing file stops the run here
/** the days the bot is not known count for neither */
function beside(c: Point[], spans: [string, number, number][]): boolean {
  const b = BOT; let n = 0;
  const mix = (w: number): Point[] => { let e = 1; return c.map((x, i) => { if (i && !(x.t > SPLIT && x.t <= RECENT)) e *= 1 + (b[day(x.t - DAY)] ?? 0) + w * (x.e / c[i - 1].e - 1); return { t: x.t, e }; }); };
  for (const [name, a, z] of spans) { const s0 = stats(mix(0), a, z), s1 = stats(mix(0.5), a, z), ok = s1.ret > 0 && (s0.ret <= 0 || s1.ret / s1.dd > s0.ret / s0.dd); if (ok) n++; line(`${name}: bot alone`, s0); line('  with this at half size', s1); }
  return n >= 2;
}
const fair = fairPrices(0, 0);
/** a coin's days: open, close, and swings; a re-issued coin counts as a new one, so nothing is held or measured across the change */
type Days = { o: Map<number, number>; h: Map<number, number>; c: Map<number, number>; piece: Map<number, number>; last: number };
const days = new Map<string, Days>();
for (const [asset, rows] of fair.daily) { const d: Days = { o: new Map(), h: new Map(), c: new Map(), piece: new Map(), last: rows[rows.length - 1].t }; unsplit(rows, DAY).forEach((u: Candle[], k) => u.forEach((b) => { d.o.set(b.t, b.o); d.h.set(b.t, b.h); d.c.set(b.t, b.c); d.piece.set(b.t, k); })); days.set(asset, d); }

if (MODE === 'carry') {
  const prem = new Map<string, Map<number, number>>(); for (const r of fdb.query('SELECT asset,t,p FROM premium').all() as { asset: string; t: number; p: number }[]) { const m = prem.get(r.asset); if (m) m.set(r.t, r.p); else prem.set(r.asset, new Map([[r.t, r.p]])); }
  const A = Date.UTC(2020, 1, 1), Z = fdb.query('SELECT max(t) t FROM funding').get() as { t: number }, END = Math.floor(Z.t / DAY) * DAY;
  const spans: [string, number, number][] = [['Feb 2020 to Jun 2022', A, Date.UTC(2022, 6, 1)], ['Jul 2022 to Dec 16 2024', Date.UTC(2022, 6, 1), SPLIT], ['Dec 17 2024 on', SPLIT, END]];
  const IN = 0.00024, OUT = 0.00006, SLOTS = 10, SHARE = 2 / 3;
  /** at midnight t everything up to then is known, and trades happen at that price */
  function pot(cost: number, without = '') {
    let cash = 1, held = 0, n = 0, tight = 0; const open = new Map<string, { units: number; put: number; gap: number }>(), out: Point[] = [], earned = new Map<string, number>(); // put: price when last sized; gap: last known premium
    const px = (a: string, t: number) => days.get(a)!.c.get(t - DAY); // the close at midnight t
    for (let t = A; t <= END; t += DAY) {
      // the day that just ended: price moves cancel, the payments and the change in the gap between future and coin do not
      for (const [a, p] of open) {
        const p1 = px(a, t), p0 = px(a, t - DAY), pay = paid(a, t - DAY, t);
        if (p1 === undefined || p0 === undefined || pay === null || days.get(a)!.piece.get(t - DAY) !== days.get(a)!.piece.get(t - 2 * DAY)) { cash -= p.units * (p0 ?? p.put) * cost; open.delete(a); n++; continue; } // the future or the coin ended: out at the last price
        const g0 = p.gap, g1 = prem.get(a)?.get(t) ?? g0, x = p.units * p1 * pay - p.units * (p1 * g1 - p0 * g0);
        p.gap = g1; if ((days.get(a)!.h.get(t - DAY) ?? 0) >= 1.5 * p.put) tight++;
        cash += x; earned.set(a, (earned.get(a) ?? 0) + x);
      }
      out.push({ t, e: cash }); held += open.size; // the pot's worth before this midnight's trades
      if (t === END) { for (const [a, p] of open) cash -= p.units * px(a, t)! * cost; out[out.length - 1].e = cash; break; }
      const slot = (cash / SLOTS) * SHARE, week = (a: string) => { const w = paid(a, t - 7 * DAY, t); return w === null ? null : w / 7; };
      for (const [a, p] of open) { const w = week(a), v = p.units * px(a, t)!; if (w === null || w < OUT || fair.place(a, t) > 20) { cash -= v * cost; open.delete(a); n++; } else if (Math.abs(v / slot - 1) > 0.25) { cash -= Math.abs(v - slot) * cost; p.units = slot / px(a, t)!; p.put = px(a, t)!; } }
      const want = [...days.keys()].filter((a) => a !== without && !open.has(a) && fair.place(a, t) <= 10 && px(a, t) !== undefined && prem.get(a)?.has(t) && (week(a) ?? 0) >= IN).sort((a, b) => week(b)! - week(a)!);
      for (const a of want) { if (open.size >= SLOTS) break; cash -= slot * cost; open.set(a, { units: slot / px(a, t)!, put: px(a, t)!, gap: prem.get(a)!.get(t)! }); n++; }
    }
    return { c: out, earned, n, tight, avgOpen: held / out.length };
  }
  const p = pot(0.003), best = [...p.earned].sort((a, b) => b[1] - a[1]);
  console.log(`C. collecting funding, ${day(A)} to ${day(END)}: ${p.n} opens and closes, ${p.avgOpen.toFixed(1)} of 10 slots in use on average; ${p.tight} days on which a slot's own third would have run out; most from ${best.slice(0, 6).map(([a, x]) => `${a} ${pc(x)}`).join(', ')}`);
  const s = spans.map(([n, a, z]) => { const v = stats(p.c, a, z); line(n, v); return v; }), all = stats(p.c, A, END); line('whole time', all);
  const twice = pot(0.006), d2 = stats(twice.c, SPLIT, END); line('last span, costs doubled', d2);
  const less = pot(0.003, best[0][0]), l = spans.map(([, a, z]) => stats(less.c, a, z).ret); console.log(`  without ${best[0][0]}: ${l.map(pc).join(', ')}`);
  console.log(`  C1 ${yes(s.every((x) => x.ret > 0))}  C2 ${yes(d2.ret > 0)}  C3 ${yes(all.yearly >= 0.05 && all.dd < 0.05)}  C4 ${yes(l.every((x) => x > 0))}  C5 ${yes(beside(p.c, spans))}`);
}

if (MODE === 'spread') {
  const A = Date.UTC(2018, 0, 1), END = Math.max(...[...days.values()].map((d) => d.last)) + DAY, SIDE = 6, POOL = 30, rnd = rng(31);
  const spans: [string, number, number][] = [['2018 to Jun 2020', A, Q0], ['Jul 2020 to Dec 16 2024', Q0, SPLIT], ['Dec 17 2024 on', SPLIT, END]];
  const names = [...days.keys()];
  /** each Monday's coins with their strength and swings, worked out once */
  const weeks = new Map<number, { a: string; s: number; vol: number }[]>();
  for (let t = A; t < END; t += DAY) if (new Date(t).getUTCDay() === 1) {
    const v: { a: string; s: number; vol: number }[] = [];
    for (const a of names) if (fair.place(a, t) <= POOL) { const d = days.get(a)!, r: number[] = []; let ok = d.o.has(t); // it has to be trading when the order goes in
      for (let k = 1; k <= 30 && ok; k++) { const x = d.c.get(t - k * DAY), y = d.c.get(t - (k + 1) * DAY); if (x === undefined || y === undefined || d.piece.get(t - k * DAY) !== d.piece.get(t - (k + 1) * DAY)) ok = false; else r.push(Math.log(x / y)); }
      if (ok) { const m = r.reduce((s, x) => s + x, 0) / 30; v.push({ a, s: d.c.get(t - DAY)! / d.c.get(t - 29 * DAY)! - 1, vol: Math.sqrt(r.reduce((s, x) => s + (x - m) ** 2, 0) / 30) }); } }
    weeks.set(t, v);
  }
  function pot(fee: number, o: { without?: string; shuffle?: boolean } = {}) {
    let eq = 1, turn = 0; let pos = new Map<string, number>(); const out: Point[] = [], earned = new Map<string, number>(); // pos: dollars held, short negative
    for (let t = A; t < END; t += DAY) {
      out.push({ t, e: eq }); // worth at midnight t, before trading
      if (weeks.has(t)) {
        let v = weeks.get(t)!.filter((x) => x.a !== o.without && x.vol > 0);
        if (o.shuffle) { const s = v.map((x) => x.s); for (let i = s.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [s[i], s[j]] = [s[j], s[i]]; } v = v.map((x, i) => ({ ...x, s: s[i] })); }
        const next = new Map<string, number>();
        if (v.length >= 3 * SIDE) { v = [...v].sort((x, y) => y.s - x.s); for (const [g, sign] of [[v.slice(0, SIDE), 1], [v.slice(-SIDE), -1]] as const) { const k = g.reduce((s, x) => s + 1 / x.vol, 0); for (const x of g) next.set(x.a, (sign * 0.5 * eq) / x.vol / k); } }
        let moved = 0; for (const a of new Set([...pos.keys(), ...next.keys()])) moved += Math.abs((next.get(a) ?? 0) - (pos.get(a) ?? 0));
        eq -= moved * fee; turn += moved / eq; pos = next;
      }
      let gain = 0;
      for (const [a, v] of pos) { const d = days.get(a)!, c1 = d.c.get(t), c0 = weeks.has(t) ? d.o.get(t) : d.c.get(t - DAY);
        if (c1 === undefined || c0 === undefined || (!weeks.has(t) && d.piece.get(t) !== d.piece.get(t - DAY))) { eq -= Math.abs(v) * fee; pos.delete(a); continue; } // stopped trading: out at the last price
        const fund = paid(a, t, t + DAY) ?? (v > 0 ? 0.0003 : 0), x = v * (c1 / c0 - 1) - v * fund; gain += x; earned.set(a, (earned.get(a) ?? 0) + x); pos.set(a, v * (c1 / c0)); }
      eq += gain;
    }
    for (const v of pos.values()) eq -= Math.abs(v) * fee;
    out.push({ t: END, e: eq }); return { c: out, earned, turn };
  }
  const p = pot(0.0008), best = [...p.earned].sort((a, b) => b[1] - a[1]);
  console.log(`D. strong against weak, ${day(A)} to ${day(END)}: turns the pot over ${(p.turn / ((END - A) / DAY / 7)).toFixed(2)} times a week; most from ${best.slice(0, 6).map(([a, x]) => `${a} ${pc(x)}`).join(', ')}`);
  const s = spans.map(([n, a, z]) => { const v = stats(p.c, a, z); line(n, v); return v; }), all = stats(p.c, A, END); line('whole time', all);
  const d2 = stats(pot(0.0016).c, SPLIT, END); line('last span, costs doubled', d2);
  const l = (() => { const q = pot(0.0008, { without: best[0][0] }); return spans.map(([, a, z]) => stats(q.c, a, z).ret); })(); console.log(`  without ${best[0][0]}: ${l.map(pc).join(', ')}`);
  const first = p.c.find((x) => x.e !== 1)!.t - DAY; console.log(`  first trade ${day(first)}; Sharpe from there ${stats(p.c, first, END).sharpe.toFixed(2)}`);
  const bare = stats(pot(0).c, A, END).sharpe; let n = 0; for (let k = 0; k < 500; k++) if (stats(pot(0, { shuffle: true }).c, A, END).sharpe >= bare) n++;
  console.log(`  ${n} of 500 runs with shuffled strengths have as good a Sharpe before fees (${bare.toFixed(2)})\n  D1 ${yes(s.every((x) => x.ret > 0))}  D2 ${yes(d2.ret > 0)}  D3 ${yes(all.sharpe >= 0.7 && all.dd < 0.2)}  D4 ${yes(l.every((x) => x > 0))}  D5 ${yes(beside(p.c, spans))}  D6 ${yes(n < 5)}`);
}
