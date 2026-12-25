// Three more ideas for the coin bot, on prices and lists with no hindsight in them (old-years-test.ts says which). Today is the whole bot as
// new-ideas-test.ts builds it: moving bets, half bets outside the ten most traded coins, shorts in weak markets, real funding.
// Everything above "Results" was written on Dec 25 2026 before any of it was run.
//   X1 close on the pause: when the share of coins above their 50-day average closes under 30%, every open buy is sold at the next hourly
//      open (today the pause only stops new buys).
//   X2 fewer at once: at most 8 buys open at a time (shorts as today, 20 positions in all).
//   X3 bet by market strength: half bets on buys while 30% to 50% of coins are above, full bets from 50%, times today's other bet rules.
// Pass marks for each: more return per point of worst drop than today on all three fair lists and on `recent`; the account ends no more than a
// tenth lower on any; and against chance: X1 fewer than 1 in 20 of 200 runs that sell as many buys at random hours of their life do as well on
// average over the fair lists, X3 fewer than 1 in 20 of 200 runs that give as many half bets to random buys. X2 must also hold with 6 and 10.
// Choices the marks left open, fixed before the first run:
//  - X1: a sale happens at the open of the coin's next bar after the hour that closed under 30%. An hour with no reading (fewer than
//    ten coins) sells nothing. A buy that would have ended inside the sale's bar is sold at that bar's open first.
//    The sale frees the coin too, as it would live: the same rule may buy it again once the market is back at 30%.
//  - "do as well on average over the fair lists" = the plain average over the three fair lists of return / worst drop.
//  - X1 chance: as many of today's buys as X1 sold on that list, each sold at the open of a random bar after its entry bar, up to and
//    including the bar it ended in; re-buys handled as in X1.
//  - X3: the reading is the one at the close of the signal bar (when the buy is decided); exactly 50% is a full bet.
//
//   mkdir data/crypto-upgrade; nice bun scripts/crypto-upgrade-test.ts fair-early|fair-old|fair-new|recent     (two or three side by side)
//   bun scripts/crypto-upgrade-test.ts verdict
//
// Results (one run; a second reviewer rebuilt it all from the raw prices and got the same numbers). None of the three goes on the bot. Return and return per point of
// worst drop, today -> idea:
//              fair-early 2018-20    fair-old 2020-24      fair-new 2025-26      recent (the bot's own coins)
//   today      +12.9%, 2.45          -0.5%, -0.02          +13.4%, 1.30          +36.9%, 6.22
//   X1         +12.2%, 2.14 worse    +2.4%, 0.12           +12.1%, 1.25 worse    +38.3%, 7.00
//   X2 (8)     +13.6%, 2.80          +1.5%, 0.09           +9.6%, 1.17 worse     +27.7%, 4.47 worse
//   X3         +13.6%, 2.55          +3.1%, 0.17           +10.9%, 1.17 worse    +30.5%, 5.99 worse
// X1 also loses to chance (196 of 200 random sales did as well), though that draw is too kind to chance: picking an hour inside a trade's
// life knows when it ends. Against hours drawn from all open ones 49 of 200 did as well, which still fails. X2 fails with 6 and 10 as well.
// The same shape as earlier tests: anything that bets less helps in the weak years 2020-24 and costs in 2025-26. X3 came nearest to beating
// chance (16 of 200; it needed under 10), nearly all of it from 2020-24. Do not tune these on the same years.
// Two limits: on fair-early most buys have no funding record and pay the flat 0.01% per 8 hours, and funding after Nov 30 2026 is missing
// for a few shorts. Both are the same for today and the ideas.
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { account, LIVE_CAPS, type AccountTrade, type Caps, type Sizer } from './lib/account';
import { adaptive, avg, BIG, CUT, data, FUNDING_PER_H, H, LONGS, range, replay, SHORT, type Seg, type T } from './lib/replay';
import { rng } from './lib/rng';
import { backtest, DEFAULT_BT, WINDOW, type BtTrade } from '../server/trading/backtest';
import { strategyById, type StrategySignal } from '../server/trading/strategies';

const OUT = data('crypto-upgrade'), FAIR = ['fair-early', 'fair-old', 'fair-new'], ALL = [...FAIR, 'recent'], MODE = process.argv[2] ?? '', RUNS = 200, HALF = 0.5;
type M = { ret: number; lo: number; hi: number; dd: number; n: number };
const pc = (x: number) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`, f = (x: number) => `${x >= 0 ? '+' : ''}${x.toFixed(3)}`, yes = (b: boolean) => (b ? 'yes' : 'NO');
const per = (m: { ret: number; dd: number }) => m.ret / m.dd;
const line = (m: M) => `${pc(m.ret).padStart(7)} (${pc(m.lo)} to ${pc(m.hi)}), worst drop ${(m.dd * 100).toFixed(1)}%, ${per(m).toFixed(2)} per point, ${m.n} trades`;
// as in new-ideas-test.ts
const better = (a: { ret: number; dd: number }, b: { ret: number; dd: number }) => (a.ret > 0 ? b.ret <= 0 || a.ret / a.dd > b.ret / b.dd : a.ret >= b.ret && a.dd <= b.dd);

if (MODE === 'verdict') {
  const res = Object.fromEntries(ALL.map((g) => [g, JSON.parse(readFileSync(join(OUT, `out-${g}.json`), 'utf8'))])) as Record<string, { m: Record<string, M>; chance: Record<string, { ret: number; dd: number }[]>; soldN: number; halfN: number }>;
  const names: Record<string, string> = { x1: 'X1 close on the pause', x2_8: 'X2 at most 8 buys', x2_6: '   at most 6', x2_10: '   at most 10', x3: 'X3 half bets under 50%' };
  const marks: Record<string, boolean> = {};
  for (const id of Object.keys(names)) {
    console.log(names[id]); let ok = true;
    for (const g of ALL) { const a = res[g].m[id], t = res[g].m.today, b = better(a, t), l = 1 + a.ret >= 0.9 * (1 + t.ret); ok &&= b && l;
      console.log(`  ${g.padEnd(11)} today ${line(t)}\n  ${''.padEnd(11)}  idea ${line(a)}  better ${yes(b)}, not a tenth lower ${yes(l)}`); }
    marks[id] = ok; console.log(`  both marks on all four lists: ${yes(ok)}`);
    if (id === 'x1' || id === 'x3') {
      const mean = (q: (x: { ret: number; dd: number }) => number, k: number) => FAIR.reduce((s, g) => s + q(k < 0 ? res[g].m[id] : res[g].chance[id][k]), 0) / 3;
      for (const [n, q] of [['return per point of drop', per], ['(for information) return', (x: { ret: number }) => x.ret]] as const) {
        const mine = mean(q, -1), v = Array.from({ length: RUNS }, (_, k) => mean(q, k)).sort((a, b) => a - b), hits = v.filter((x) => x >= mine).length;
        console.log(`  chance, ${n}: idea ${mine.toFixed(3)}, today ${(FAIR.reduce((s, g) => s + q(res[g].m.today), 0) / 3).toFixed(3)}, random runs middle ${v[RUNS >> 1].toFixed(3)} (5% to 95%: ${v[10].toFixed(3)} to ${v[189].toFixed(3)}); ${hits} of ${RUNS} do as well: under 1 in 20 ${yes(hits < RUNS / 20)}`);
        if (q === per) marks[id] &&= hits < RUNS / 20;
      }
      for (const g of FAIR) console.log(`    ${g}: ${res[g].chance[id].filter((x) => per(x) >= per(res[g].m[id])).length} of ${RUNS} random runs do as well on this list alone`);
    }
  }
  console.log(`\nPASS  X1 ${yes(marks.x1)}   X2 ${yes(marks.x2_8 && marks.x2_6 && marks.x2_10)} (8: ${yes(marks.x2_8)}, 6: ${yes(marks.x2_6)}, 10: ${yes(marks.x2_10)})   X3 ${yes(marks.x3)}`);
  process.exit(0);
}
if (!ALL.includes(MODE)) throw new Error(`say ${ALL.join(', ')} or verdict`);

// ---- funding, copied from new-ideas-test.ts ----------------------------------------------------------------------------
const fdb = new Database(data('history-funding.db'), { readonly: true }); fdb.exec('PRAGMA busy_timeout=15000');
const pays = new Map<string, { t: number[]; sum: number[] }>();
for (const r of fdb.query('SELECT asset,t,rate FROM funding ORDER BY asset,t').all() as { asset: string; t: number; rate: number }[]) {
  let p = pays.get(r.asset); if (!p) pays.set(r.asset, (p = { t: [], sum: [0] })); p.t.push(r.t); p.sum.push(p.sum[p.sum.length - 1] + r.rate);
}
fdb.close();
const upto = (p: { t: number[] }, t: number) => { let a = 0, b = p.t.length; while (a < b) { const m = (a + b) >> 1; if (p.t[m] <= t) a = m + 1; else b = m; } return a; };
function paid(asset: string, from: number, to: number): number | null {
  const p = pays.get(asset); if (!p) return null;
  const a = upto(p, from), b = upto(p, to); let last = a ? p.t[a - 1] : -Infinity; if (from - last > 9 * H) return null;
  for (let i = a; i < b; i++) { if (p.t[i] - last > 9 * H) return null; last = p.t[i]; }
  return to - last > 9 * H ? null : p.sum[b] - p.sum[a];
}
const real = (asset: string, a: number, z: number, short: boolean) => { const p = paid(asset, a, z); return p === null ? null : short ? -p : p; };

// ---- today, as new-ideas-test.ts builds it -----------------------------------------------------------------------------
const g = replay(MODE), { healthy, live, place, run, above50 } = g;
const every = run(LONGS, healthy, { funding: real }), rs = run([SHORT], live, { funding: real });
const segOf = new Map<string, Seg[]>(); for (const s of g.segs) segOf.set(s.asset, [...(segOf.get(s.asset) ?? []), s]);
const atMemo = new Map<string, number>();
const at = (asset: string, t: number) => { const k = `${asset}|${t}`; let v = atMemo.get(k); if (v === undefined) atMemo.set(k, (v = Math.min(...segOf.get(asset)!.map((s) => (s.b[0].t <= t && s.b[s.b.length - 1].t >= t ? place(s, t - H) : Infinity))))); return v; };
const bot = (buys: T[], more?: (i: number) => number) => [...buys.map((t, i) => ({ ...t, w: (at(t.asset, t.entryT) <= BIG ? 1 : 0.5) * (more?.(i) ?? 1) })), ...rs];
const hash = (s: string) => { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return h >>> 0; };
const med = (v: number[]) => [...v].sort((p, q) => p - q)[v.length >> 1];
const jitMemo = new Map<string, number[]>();
/** the same small shift in entry time per trade and tie order as new-ideas-test.ts */
const jit = (t: T) => { const k = `${t.asset}|${t.id}|${t.entryT}`; let v = jitMemo.get(k); if (!v) jitMemo.set(k, (v = Array.from({ length: 41 }, (_, i) => rng(hash(`${k}|${i}`))() * 60_000))); return v; };
type Pass = (x: AccountTrade[]) => { ret: number; dd: number; n: number };
/** the shift leaves no ties, so account()'s own 21 tie orders all come out the same: one is enough (checked below) */
const lib: Pass = (x) => account(x, LIVE_CAPS, undefined, 1, adaptive), lib21: Pass = (x) => account(x, LIVE_CAPS, undefined, 21, adaptive);
const total = (x: T[], p: Pass = lib): M => { const j = x.map(jit), v = Array.from({ length: 41 }, (_, k) => p(x.map((t, i) => ({ ...t, entryT: t.entryT - j[i][k] })))), r = v.map((y) => y.ret); return { ret: med(r), lo: Math.min(...r), hi: Math.max(...r), dd: med(v.map((y) => y.dd)), n: med(v.map((y) => y.n)) }; };

/** account.ts's pass again (it is not exported), with a limit on the buys open at once */
function capped(ts: AccountTrade[], caps: Caps, buys: number, sizer: Sizer) {
  const idx = ts.map((_, i) => i).sort((a, b) => ts[a].entryT - ts[b].entryT || a - b), isBuy = (t: AccountTrade) => (t as T).id !== SHORT;
  let eq = 1, peak = 1, dd = 0, n = 0, refused = 0; const open: { t: AccountTrade; notional: number }[] = [];
  const settle = (start: number) => { for (;;) { let k = -1; for (let i = 0; i < open.length; i++) if (open[i].t.exitT < start && (k < 0 || open[i].t.exitT < open[k].t.exitT)) k = i; if (k < 0) return;
    const { t, notional } = open.splice(k, 1)[0]; eq += notional * t.stopFrac * t.r; sizer.closed(t); peak = Math.max(peak, eq); dd = Math.max(dd, 1 - eq / peak); } };
  for (const i of idx) { const t = ts[i]; settle(t.entryT);
    if (open.length >= caps.open || open.some((o) => o.t.asset === t.asset)) continue;
    if (isBuy(t) && open.filter((o) => isBuy(o.t)).length >= buys) { refused++; continue; }
    const w = (t.w ?? 1) * sizer.at(t), notional = eq * Math.min((caps.risk * w) / t.stopFrac, caps.position);
    if (open.reduce((s, o) => s + o.notional, 0) + notional > eq * caps.gross + 1e-12) continue;
    open.push({ t, notional }); n++; }
  settle(Infinity); return { ret: eq - 1, dd, n, refused };
}
const withCap = (buys: number): Pass => (x) => capped(x, LIVE_CAPS, buys, adaptive());

// ---- the buys again, one signal at a time, so a sale can be put anywhere in a trade's life -----------------------------------
const params = new Map<string, Record<string, number>>();
{ const db = new Database(data('axon.db'), { readonly: true }); db.exec('PRAGMA busy_timeout=15000');
  for (const id of LONGS) { const r = db.query('SELECT params FROM strategies WHERE id=?').get(id) as { params: string } | null; params.set(id, { ...strategyById.get(id)!.defaults, ...(r?.params ? JSON.parse(r.params) : {}) }); } db.close(); }
const CFG = { ...DEFAULT_BT, riskPct: 0.005, maxPositionPct: 0.5 }, SLIP = CFG.slippageBps / 1e4;
type Chain = { id: string; s: Seg; idx: Map<number, number>; sig: number[] };
type Life = { t: BtTrade; e: number; x: number } | null; // entry bar and exit bar; null: the order was never filled
const chains: Chain[] = [], lives = new Map<Chain, Map<number, Life>>();
for (const id of LONGS) {
  const got = new Map<Seg, number[]>(); run([id], (s, t) => { if (healthy(s, t)) { const v = got.get(s); if (v) v.push(t); else got.set(s, [t]); } return false; });
  for (const s of g.segs) { const v = got.get(s); if (!v) continue; const idx = new Map(s.b.map((b, i) => [b.t, i])); const c = { id, s, idx, sig: v.map((t) => idx.get(t)!) }; chains.push(c); lives.set(c, new Map()); }
}
/** what the backtester does with one signal, on the bars from it on */
function life(c: Chain, i: number): Life {
  const m = lives.get(c)!; let v = m.get(i); if (v !== undefined) return v;
  const st = strategyById.get(c.id)!, p = params.get(c.id)!, x = st.evaluate(c.s.b.slice(Math.max(0, i + 1 - WINDOW), i + 1), p) as StrategySignal; if (!x) throw new Error('no signal where the replay had one');
  const b = c.s.b.slice(i, i + 3 * x.maxBars + 5), sigs = new Array(b.length).fill(null); sigs[0] = x;
  const t = backtest(b, { ...st, minBars: 0 }, p, CFG, 0, b.length, sigs).trades[0]; v = null;
  if (t) { if (t.reason === 'end_of_data' && i + b.length < c.s.b.length) throw new Error('window too short'); v = { t, e: c.idx.get(t.entryT)!, x: c.idx.get(t.exitT)! }; }
  m.set(i, v); return v;
}
/** a trade's R for a market sale that was asked for at `price` (slippage and the taker fee come off here), or as it stood */
const priced = (c: Chain, t: BtTrade, exitT: number, price: number | null) => {
  let pnl = t.pnl;
  if (price !== null) { const exit = price * (1 - SLIP); pnl = (exit - t.entry) * t.qty - t.qty * exit * CFG.feeRate - t.qty * t.entry * CFG.makerFeeRate!; }
  const stopFrac = t.risk! / (t.entry * t.qty); return { stopFrac, r: pnl / t.risk! - (real(c.s.asset, t.entryT, exitT, false) ?? (FUNDING_PER_H * (exitT - t.entryT)) / H) / stopFrac };
};
type B = T & { c: Chain; i: number; e: number; x: number; sold: boolean; kept: number }; // kept: the R it would have had without the sale
/** every buy one rule makes on one coin; sell() names the bar at whose open a trade is sold, if it is */
function walk(c: Chain, sell?: (c: Chain, i: number, l: NonNullable<Life>) => number | null): B[] {
  const out: B[] = []; let free = 0;
  for (const i of c.sig) { if (i < free) continue; const l = life(c, i); if (!l) { free = i + 1; continue; }
    const j = sell?.(c, i, l) ?? null, sold = j !== null && j > l.e && j <= l.x, x = sold ? j : l.x, exitT = c.s.b[x].t, v = priced(c, l.t, exitT, sold ? c.s.b[x].o : null);
    out.push({ id: c.id, asset: c.s.asset, entryT: l.t.entryT, exitT, ...v, reason: sold ? 'sold' : l.t.reason, c, i, e: l.e, x, sold, kept: sold ? priced(c, l.t, l.t.exitT, null).r : v.r }); free = x; }
  return out;
}
const out: string[] = [], say = (s: string) => { console.log(s); out.push(s); };
say(`${MODE}: ${new Date(g.from).toISOString().slice(0, 10)} to ${new Date(g.to).toISOString().slice(0, 10)}`);

// ---- checks ----------------------------------------------------------------------------------------------------------
const base = chains.map((c) => walk(c)), mine = base.flat();
{ const key = (t: T) => `${t.id}|${t.asset}|${t.entryT}`, a = new Map(mine.map((t) => [key(t), t])); let bad = 0, worst = 0;
  for (const t of every) { const m = a.get(key(t)); if (!m || m.exitT !== t.exitT || m.reason !== t.reason || Math.abs(m.stopFrac - t.stopFrac) > 1e-12) bad++; else worst = Math.max(worst, Math.abs(m.r - t.r)); }
  say(`check: my walk makes ${mine.length} buys, the replay ${every.length}; ${bad} differ, largest difference in R ${worst.toExponential(1)}`); if (bad || mine.length !== every.length || worst > 1e-9) throw new Error('the walk does not match the replay');
  // the sale formula against exits the backtester booked itself: the timer sells at the close, a gap at the open
  let n = 0, w = 0; for (const t of mine) if (t.reason === 'time_stop' || t.reason === 'stop_gap') { const l = life(t.c, t.i)!, bar = t.c.s.b[t.x]; n++; w = Math.max(w, Math.abs(priced(t.c, l.t, t.exitT, t.reason === 'time_stop' ? bar.c : bar.o).r - t.r)); }
  say(`check: the sale formula on ${n} timer and gap exits the backtester booked: largest difference in R ${w.toExponential(1)}`); if (w > 1e-9) throw new Error('sale formula'); }
const m: Record<string, M> = {}, book = bot(every);
m.today = total(book);
{ const a = total(book, lib21), b = total(book, withCap(1e9)), same = (x: M, y: M) => x.ret === y.ret && x.dd === y.dd && x.n === y.n && x.lo === y.lo && x.hi === y.hi; say(`check: 21 tie orders give the same ${yes(same(a, m.today))}; my account pass without a limit gives the same ${yes(same(b, m.today))}`); if (!same(a, m.today) || !same(b, m.today)) throw new Error('account'); }
say(`today          ${line(m.today)}   [buys ${every.length}, ${f(avg(every))} R; shorts ${rs.length}, ${f(avg(rs))} R]`);

// ---- X1 ----------------------------------------------------------------------------------------------------------------
const weakT = g.times.filter((t) => above50(t)! < CUT).sort((a, b) => a - b);
const after = (v: number[], t: number) => { let a = 0, b = v.length; while (a < b) { const k = (a + b) >> 1; if (v[k] < t) a = k + 1; else b = k; } return a; }; // first at or after t
const pause = (c: Chain, _: number, l: NonNullable<Life>) => { const k = after(weakT, l.t.entryT); if (k === weakT.length) return null; let j = l.e + 1; while (j <= l.x && c.s.b[j].t <= weakT[k]) j++; return j <= l.x ? j : null; };
const x1 = chains.map((c) => walk(c, pause)).flat(), sold = x1.filter((t) => t.sold);
m.x1 = total(bot(x1)); say(`X1             ${line(m.x1)}   [buys ${x1.length}, ${f(avg(x1))} R]`);
say(`  sold ${sold.length} buys at ${new Set(sold.map((t) => t.exitT)).size} different hours: ${f(avg(sold))} R sold against ${f(sold.reduce((s, t) => s + t.kept, 0) / sold.length)} R had they been kept; ${sold.filter((t) => t.r > t.kept).length} better sold; ${x1.length - every.length} more buys overall`);
{ const t = sold[sold.length >> 1], l = life(t.c, t.i)!, b = t.c.s.b, d = (x: number) => new Date(x).toISOString().slice(0, 16); say(`  example ${t.asset} ${t.id}: signal ${d(b[t.i].t)} (share ${above50(b[t.i].t)!.toFixed(2)}), bought ${d(t.entryT)} at ${l.t.entry}; shares at the closes before the sale ${b.slice(t.x - 2, t.x).map((q) => above50(q.t)?.toFixed(2)).join(', ')}; sold ${d(t.exitT)} at the open ${b[t.x].o}: ${f(t.r)} R; without it ${l.t.reason} ${d(l.t.exitT)} at ${l.t.exit}: ${f(t.kept)} R`); }

// ---- X2, X3 --------------------------------------------------------------------------------------------------------------
for (const n of [6, 8, 10]) { m[`x2_${n}`] = total(book, withCap(n)); say(`X2 at most ${String(n).padEnd(4)}${line(m[`x2_${n}`])}`); }
{ const c8 = capped(book.map((t) => ({ ...t, entryT: t.entryT - jit(t)[0] })), LIVE_CAPS, 8, adaptive()); say(`  at 8 the limit turned away ${c8.refused} buys (first tie order)`); }
const sigT = new Map(mine.map((t) => [`${t.id}|${t.asset}|${t.entryT}`, t.c.s.b[t.i].t])), share = every.map((t) => above50(sigT.get(`${t.id}|${t.asset}|${t.entryT}`)!)!);
if (share.some((x) => !(x >= CUT))) throw new Error('a buy under 30%');
const half = every.filter((_, i) => share[i] < HALF), full = every.filter((_, i) => share[i] >= HALF);
m.x3 = total(bot(every, (i) => (share[i] < HALF ? 0.5 : 1))); say(`X3             ${line(m.x3)}`);
say(`  half bets on ${half.length} of ${every.length} buys: those earned ${f(avg(half))} R, the rest ${f(avg(full))} R (90% range of full less half ${range(full, half).map(f).join(' to ')})`);

// ---- against chance ------------------------------------------------------------------------------------------------------
const chance: Record<string, { ret: number; dd: number }[]> = { x1: [], x3: [] };
if (FAIR.includes(MODE)) {
  const rnd = rng(20261225 + FAIR.indexOf(MODE)), can = mine.filter((t) => t.x > t.e), shuffled = <X>(v: X[]) => { const p = [...v]; for (let i = p.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)); [p[i], p[j]] = [p[j], p[i]]; } return p; };
  let lo = Infinity, hi = 0, sr = 0;
  for (let k = 0; k < RUNS; k++) {
    // a re-buy can push out a later buy that was picked too, so picks are added until as many are sold as X1 sold
    const order = shuffled(can), pick = new Map<Chain, Map<number, number>>(), now = new Map<Chain, B[]>(chains.map((c, i) => [c, base[i]])); let n = 0, q = 0;
    const count = (c: Chain) => now.get(c)!.reduce((s, t) => s + (t.sold ? 1 : 0), 0);
    while (n < sold.length && q < order.length) { const t = order[q++], p = pick.get(t.c) ?? new Map<number, number>(); pick.set(t.c, p); p.set(t.i, t.e + 1 + Math.floor(rnd() * (t.x - t.e))); n -= count(t.c); now.set(t.c, walk(t.c, (_, i) => p.get(i) ?? null)); n += count(t.c); }
    const x = [...now.values()].flat(), s = x.filter((t) => t.sold); lo = Math.min(lo, s.length); hi = Math.max(hi, s.length); sr += avg(s) - s.reduce((a, t) => a + t.kept, 0) / s.length;
    const v = total(bot(x)); chance.x1.push({ ret: v.ret, dd: v.dd });
    const pickHalf = new Set(shuffled(every.map((_, i) => i)).slice(0, half.length)), w = total(bot(every, (i) => (pickHalf.has(i) ? 0.5 : 1))); chance.x3.push({ ret: w.ret, dd: w.dd });
  }
  say(`chance X1: ${RUNS} runs sold ${lo} to ${hi} buys (X1 ${sold.length}); a random sale changes a buy by ${f(sr / RUNS)} R on average, X1's by ${f(avg(sold) - sold.reduce((s, t) => s + t.kept, 0) / sold.length)} R; middle ${pc(med(chance.x1.map((x) => x.ret)))}, ${med(chance.x1.map(per)).toFixed(2)} per point`);
  say(`chance X3: ${RUNS} runs with ${half.length} half bets; middle ${pc(med(chance.x3.map((x) => x.ret)))}, ${med(chance.x3.map(per)).toFixed(2)} per point`);
}
await Bun.write(join(OUT, `out-${MODE}.json`), JSON.stringify({ m, chance, soldN: sold.length, halfN: half.length }));
await Bun.write(join(OUT, `out-${MODE}.txt`), out.join('\n') + '\n');

// ---- added after the first full run, for information only; no mark uses it ---------------------------------------------------
// A random hour of a buy's own life is picked knowing when that life ends, so buys about to be stopped out are sold just before the
// stop: random sales gain R for that reason alone. Drawing among all the hours all buys were open (a coin toss every hour, which a
// bot could really do) has no such knowledge. Also X1 read without re-buys: the coin stays blocked until the old trade would have ended.
{
  const info: string[] = [`${MODE}, for information only`], note = (s: string) => { console.log(s); info.push(s); };
  const gain = (t: B, j: number) => priced(t.c, life(t.c, t.i)!.t, t.c.s.b[j].t, t.c.s.b[j].o).r - t.r;
  let a = 0, na = 0, b = 0, nb = 0; const hours: [B, number][] = [];
  for (const t of mine) if (t.x > t.e) { let s = 0; for (let j = t.e + 1; j <= t.x; j++) { const d = gain(t, j); s += d; b += d; nb++; hours.push([t, j]); } a += s / (t.x - t.e); na++; }
  note(`selling changes a buy by ${f(a / na)} R when every buy counts once (the spec's draw), ${f(b / nb)} R when every open hour counts once; X1's sales ${f(avg(sold) - sold.reduce((s, t) => s + t.kept, 0) / sold.length)} R`);
  const plain = mine.map((t) => { const j = pause(t.c, t.i, life(t.c, t.i)!); return j === null ? t : { ...t, exitT: t.c.s.b[j].t, ...priced(t.c, life(t.c, t.i)!.t, t.c.s.b[j].t, t.c.s.b[j].o) }; }), p = total(bot(plain));
  note(`X1 without re-buys ${line(p)}  better ${yes(better(p, m.today))}`);
  const runs: { ret: number; dd: number }[] = [];
  if (FAIR.includes(MODE)) {
    const rnd = rng(777 + FAIR.indexOf(MODE));
    for (let k = 0; k < RUNS; k++) {
      const pick = new Map<Chain, Map<number, number>>(), now = new Map<Chain, B[]>(chains.map((c, i) => [c, base[i]])); let n = 0; const count = (c: Chain) => now.get(c)!.reduce((s, t) => s + (t.sold ? 1 : 0), 0);
      while (n < sold.length) { const [t, j] = hours[Math.floor(rnd() * hours.length)], q = pick.get(t.c) ?? new Map<number, number>(); if (q.has(t.i)) continue; pick.set(t.c, q); q.set(t.i, j); n -= count(t.c); now.set(t.c, walk(t.c, (_, i) => q.get(i) ?? null)); n += count(t.c); }
      const v = total(bot([...now.values()].flat())); runs.push({ ret: v.ret, dd: v.dd });
    }
    note(`random open hours: middle ${pc(med(runs.map((x) => x.ret)))}, ${med(runs.map(per)).toFixed(2)} per point; ${runs.filter((x) => per(x) >= per(m.x1)).length} of ${RUNS} do as well as X1 on this list`);
  }
  await Bun.write(join(OUT, `info-${MODE}.json`), JSON.stringify(runs)); await Bun.write(join(OUT, `info-${MODE}.txt`), info.join('\n') + '\n');
}
