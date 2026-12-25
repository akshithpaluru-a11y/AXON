// Can the stock bot (server/broker/equity-trend.ts) do more with the same idea? Today every name has its own equal slot: in the
// name while it closes above its own 200-day average ("line"), else in cash. That trails simply holding the market, partly because
// about a third of the money sits idle. "market" below is SPY, or VFINX (an S&P 500 fund) for the older fund lists.
//   P park       as today, but a slot whose name is below its line holds the market fund while the market is above its own line
//   T two keys   out of a name only when both it and the market closed below their lines; back in as soon as either is above
//   M market key every slot in its name while the market is above its line, all in cash while it is below
//   E month end  today's rule, read only on the last trading day of each month (looked good in stock-picks-test.ts, never settled)
// Decisions at the close, trades at the next open (funds have one price a day: the next close), 0.05% a side, dividends counted,
// idle money at the T-bill rate. A slot's money is never moved to another slot. A close exactly on a line changes nothing.
//
// Written down before any of it was run (Dec 25 2026):
//   1. On lists earlier tests used (30 biggest stocks of 2009, 13 US ETFs, 16 country ETFs), against today: more a year in all three,
//      in both halves of at least two; more return per point of worst drop in at least two; and in all three a worst drop at least a
//      quarter smaller than holding every name.
//   2. Of those that pass, only the one with the best average return per point goes on. The rest are reported, not used.
//   3. On lists no test had read (26 of the Dow 30 of January 2000; 19 Fidelity sector funds 1988 to 1999, and since 2000): more a year
//      than today in all three, worst drop on average no more than 5 points deeper, return per point at least as good on average.
//   It goes on the paper bot only if it passes 1 and 3. Beating the market is reported either way and is not a pass mark.
//   The Dow list leaves out Alcoa, Kodak, General Motors and the old AT&T, whose full prices are gone; that flatters staying in.
//
// 4. Idle money, added after 1 to 3 had been run and before any fund's price was looked at (same day). The tests above and
//    stock-test.ts let idle money earn the T-bill rate. The live paper account pays nothing on cash (no interest entries since it
//    was opened), so the bot does worse than its own tests. The fix would be to keep the idle part of the slots in a T-bill fund.
//    Alpaca's paper accounts do not pay dividends either, so the fund has to be one that grows in price instead: BOXX.
//      a. The rule with idle slots in BIL (real prices with dividends, June 2007 on, every slot trading it on its own at 0.05% a
//         side; the bot would net those moves out) makes more a year than with idle cash earning nothing in all five lists that
//         run since then, and its worst drop is no more than half a point deeper in any.
//      b. BOXX itself, from its first full month, made within 0.3 points a year of the T-bill rate, never fell more than 0.5% from
//         a peak, and paid no dividend worth noticing (price alone within 0.1 points a year of price with dividends).
//    It goes on the paper bot only if both hold. It says nothing about picking better stocks.
//    (b held. a failed: no gain in three lists, because 5 to 9 fund trades a slot a year cost as much as the interest, most of which
//    was near zero from 2009 to 2021.)
//      c. Second try, written after a failed and before this was run: the fund the way a bot would really hold it. One holding for
//         all the slots together, moved at the open, only when it is off by more than one thirtieth of the money (about one stock
//         slot), and only while T-bills pay over 1% a year. Same 0.05% a side. Goes live, with b, if in all five lists it makes more
//         a year than idle cash earning nothing, in neither half loses more than 0.05 points a year to it, and has a worst drop
//         no more than half a point deeper.
//
// Results (Dec 25 2026; someone who had not seen this file rebuilt 1 to 3 from the rules above, a second reviewer rebuilt 4c).
//   1 to 3: nothing goes live. Park, two keys and the market key failed 1. Month end passed it easily (+1.1, +1.9 and +0.6 points a year,
//     better per point in all three) and made more on all three new lists too (+0.3, +0.3, +0.5) with drops no deeper on average, but
//     its return per point there averaged 0.54 against 0.61: on the 1988-1999 funds its worst drop was 18%, not 13%. That mark
//     was set beforehand, so it stays off. Do not soften the mark; look again only at closes after Dec 25 2026.
//   4: a failed, b and c held. One shared holding of the fund is on the paper bot (server/broker/equity-trend.ts, parkIdle). It adds 0.1
//     to 0.3 points a year since 2007, nearly all of it from years when T-bills paid well, so expect more now (over 4%) and nothing
//     when they pay under 1%. It is interest, not better picking. The drops above look up to 1.6 points smaller with it, mostly
//     from one wrong BIL open in the data (Mar 18 2008): without that price it is "no deeper", and the gains are 0.10 to 0.24.
//     It does not pass at 0.10% a side, so the fund has to trade close to its last price; BOXX's opens since 2023 did (0.02%).
//
//   bun scripts/stock-upgrade-test.ts
import { join } from 'node:path';
import { loadDaily, type Bar } from './lib/daily-stocks';

const COST = 0.0005, N = 200, END = '2026-12-25';
const words = (s: string) => s.split(' ');
const FUNDS = words('FSELX FSPHX FDFAX FSENX FSTCX FIDSX FSCSX FSUTX FSCHX FSRBX FSDAX FSLBX FSRPX FSAVX FSPTX FBIOX FSVLX FSHCX FSDPX');
const GROUPS = [
  { name: '30 biggest stocks of 2009', market: 'SPY', from: '2010-01-04', to: END, fill: 'o', fresh: false, syms: words('XOM MSFT WMT GOOGL AAPL JNJ PG IBM JPM GE BRK-B CVX T WFC KO PFE CSCO ORCL BAC HPQ INTC PM MRK PEP ABT VZ QCOM SLB COP GS') },
  { name: '13 US ETFs', market: 'SPY', from: '2000-01-03', to: END, fill: 'o', fresh: false, syms: words('SPY QQQ DIA IWM XLK XLF XLE XLV XLY XLP XLI XLU XLB') },
  { name: '16 country ETFs', market: 'SPY', from: '2000-01-03', to: END, fill: 'o', fresh: false, syms: words('EWA EWC EWD EWG EWH EWI EWJ EWK EWL EWM EWN EWP EWQ EWS EWU EWW') },
  { name: '26 of the Dow 30 of 2000', market: 'SPY', from: '2000-01-03', to: END, fill: 'o', fresh: true, syms: words('AXP T BA CAT C KO DIS DD XOM GE HPQ HD HON IBM INTC IP JNJ JPM MCD MRK MMM MO MSFT PG RTX WMT') },
  { name: '19 sector funds 1988-1999', market: 'VFINX', from: '1988-01-04', to: '2000-01-01', fill: 'c', fresh: true, syms: FUNDS },
  { name: '19 sector funds since 2000', market: 'VFINX', from: '2000-01-03', to: END, fill: 'c', fresh: true, syms: FUNDS },
] as const;
type Rule = 'today' | 'park' | 'two keys' | 'market key' | 'month end' | 'bills';
type Where = 'name' | 'market' | 'cash';

const bars = new Map<string, Bar[]>();
for (const s of new Set(['^IRX', 'BIL', 'BOXX', ...GROUPS.flatMap((g) => [g.market, ...g.syms])])) bars.set(s, await loadDaily(s));

/** A name on a calendar: its bar that day (null when it did not trade), its last close, and whether that close is above its line. */
function on(sym: string, cal: string[]) {
  const b = bars.get(sym)!, bar: (Bar | null)[] = [], close: number[] = [], above: (boolean | null)[] = [];
  let j = 0, sum = 0, last = NaN, up: boolean | null = null;
  for (const d of cal) {
    let hit: Bar | null = null;
    for (; j < b.length && b[j].d <= d; j++) {
      sum += b[j].c; if (j >= N) sum -= b[j - N].c;
      if (j >= N - 1 && b[j].c !== sum / N) up = b[j].c > sum / N;
      last = b[j].c; if (b[j].d === d) hit = b[j];
    }
    bar.push(hit); close.push(last); above.push(up);
  }
  return { bar, close, above };
}
type On = ReturnType<typeof on>;

function run(names: On[], market: On, cal: string[], rate: number[], fill: 'o' | 'c', rule: Rule, other = market) { // other: what a slot in 'market' really holds
  const total = new Float64Array(cal.length), spare = new Float64Array(cal.length); let trades = 0, idle = 0;
  const ends = cal.map((d, k) => k + 1 < cal.length && d.slice(0, 7) !== cal[k + 1].slice(0, 7));
  for (const x of names) {
    let cash = 1 / names.length, sh = 0, at = 'cash' as Where, want = 'cash' as Where;
    const px = (w: Where, k: number) => (w === 'name' ? x : other).bar[k]![fill];
    for (let k = 0; k < cal.length; k++) {
      if (k) cash *= 1 + rate[k - 1];
      if (want !== at && x.bar[k] && other.bar[k]) { // whatever was decided at an earlier close
        if (at !== 'cash') { cash = sh * px(at, k) * (1 - COST); sh = 0; trades++; }
        if (want !== 'cash') { sh = (cash * (1 - COST)) / px(want, k); cash = 0; trades++; }
        at = want;
      }
      const up = x.above[k], mk = market.above[k];
      if (up !== null && mk !== null) {
        if (rule === 'today') want = up ? 'name' : 'cash';
        else if (rule === 'bills') want = up ? 'name' : 'market';
        else if (rule === 'park') want = up ? 'name' : mk ? 'market' : 'cash';
        else if (rule === 'two keys') want = up || mk ? 'name' : 'cash';
        else if (rule === 'market key') want = mk ? 'name' : 'cash';
        else if (ends[k]) want = up ? 'name' : 'cash';
      }
      total[k] += cash + (at === 'cash' ? 0 : sh * (at === 'name' ? x : other).close[k]);
      if (at === 'cash') idle++;
      spare[k] += cash;
    }
  }
  return { v: [...total], spare, trades, idle: idle / names.length / cal.length };
}
/** Bought on the first day it can be, kept. */
const hold = (names: On[], cal: string[]) => cal.map((_, k) => names.reduce((s, x) => { const f = x.close.findIndex((c) => !Number.isNaN(c)); return s + (k < f ? 1 : x.close[k] / x.close[f]); }, 0) / names.length);

function score(cal: string[], v: number[]) {
  const e = v.length - 1, m = e >> 1, g = (a: number, b: number) => (v[b] / v[a]) ** (365.25 / ((Date.parse(cal[b]) - Date.parse(cal[a])) / 86_400_000)) - 1;
  let peak = 0, dd = 0; for (const x of v) { peak = Math.max(peak, x); dd = Math.max(dd, 1 - x / peak); }
  return { year: g(0, e), h1: g(0, m), h2: g(m, e), dd, per: g(0, e) / dd };
}
type Score = ReturnType<typeof score>;
const pc = (x: number) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`.padStart(8), RULES: Rule[] = ['today', 'park', 'two keys', 'market key', 'month end'];
const out: { name: string; fresh: boolean; s: Record<string, Score> }[] = [];
for (const g of GROUPS) {
  const cal = bars.get(g.market)!.map((b) => b.d).filter((d) => d >= g.from && d < g.to), names = g.syms.map((s) => on(s, cal)), market = on(g.market, cal);
  const ir = new Map(bars.get('^IRX')!.map((b) => [b.d, b.raw])); let r = 0;
  const rate = cal.map((d) => { const x = ir.get(d); if (x !== undefined && x >= 0 && x < 25) r = x; return r / 100 / 252; }), none = cal.map(() => 0);
  const s: Record<string, Score> = {}, years = cal.length / 252;
  console.log(`\n${g.name}${g.fresh ? ' (never used before)' : ''}, ${cal[0]} to ${cal.at(-1)}\n  ${''.padEnd(26)}  a year    drop 1st half 2nd half per point  in cash trades/yr`);
  const show = (n: string, v: number[], more = '') => { const x = (s[n] = score(cal, v)); console.log(`  ${n.padEnd(26)}${pc(x.year)}${pc(-x.dd)}${pc(x.h1)}${pc(x.h2)}${x.per.toFixed(2).padStart(10)}${more}`); };
  show('hold the market', hold([market], cal)); show('hold every name', hold(names, cal));
  for (const rule of RULES) { const x = run(names, market, cal, rate, g.fill, rule); show(rule, x.v, `${(x.idle * 100).toFixed(0).padStart(8)}%${(x.trades / years).toFixed(0).padStart(10)}`); }
  for (const rule of ['today', 'park'] as Rule[]) show(`${rule}, idle cash earns 0`, run(names, market, cal, none, g.fill, rule).v);
  out.push({ name: g.name, fresh: g.fresh, s });
}

const avg = (x: number[]) => x.reduce((a, b) => a + b, 0) / x.length;
console.log('\n1. on the lists used before, against today');
const old = out.filter((g) => !g.fresh), passed: [Rule, number][] = [];
for (const rule of RULES.slice(1)) {
  const d = old.map(({ s }) => ({ more: s[rule].year > s.today.year, halves: s[rule].h1 > s.today.h1 && s[rule].h2 > s.today.h2, per: s[rule].per > s.today.per, calm: s[rule].dd <= 0.75 * s['hold every name'].dd }));
  const n = (f: (x: (typeof d)[number]) => boolean) => d.filter(f).length, ok = n((x) => x.more) === 3 && n((x) => x.halves) >= 2 && n((x) => x.per) >= 2 && n((x) => x.calm) === 3, per = avg(old.map(({ s }) => s[rule].per));
  console.log(`  ${rule.padEnd(12)} more a year ${n((x) => x.more)}/3, in both halves ${n((x) => x.halves)}/3, better per point ${n((x) => x.per)}/3, drop a quarter smaller than holding ${n((x) => x.calm)}/3, average per point ${per.toFixed(3)} -> ${ok ? 'passes' : 'fails'}`);
  if (ok) passed.push([rule, per]);
}
const best = passed.sort((a, b) => b[1] - a[1])[0]?.[0];
console.log(`2. goes on: ${best ?? 'none'}`);
if (best) {
  const f = out.filter((g) => g.fresh).map(({ s }) => ({ more: s[best].year - s.today.year, deeper: s[best].dd - s.today.dd, per: s[best].per - s.today.per }));
  const ok = f.every((x) => x.more > 0) && avg(f.map((x) => x.deeper)) <= 0.05 && avg(f.map((x) => x.per)) >= 0;
  console.log(`3. on the new lists: ${f.map((x) => pc(x.more).trim()).join(', ')} a year, worst drop ${pc(avg(f.map((x) => x.deeper))).trim()} deeper on average, per point ${avg(f.map((x) => x.per)).toFixed(3)} on average -> ${ok ? 'PASSES' : 'does not pass'}`);
}

console.log('\n4. idle money in a T-bill fund');
const bills = GROUPS.filter((g) => g.to === END).map((g) => {
  const cal = bars.get(g.market)!.map((b) => b.d).filter((d) => d >= (g.from > '2007-06-01' ? g.from : '2007-06-01') && d < g.to), names = g.syms.map((s) => on(s, cal)), market = on(g.market, cal), bil = on('BIL', cal), none = cal.map(() => 0);
  const a = score(cal, run(names, market, cal, none, g.fill, 'today').v), b = score(cal, run(names, market, cal, none, g.fill, 'bills', bil).v);
  console.log(`  ${g.name.padEnd(28)} from ${cal[0]}: idle cash ${pc(a.year).trim()} a year, drop ${pc(-a.dd).trim()}; idle money in BIL ${pc(b.year).trim()}, drop ${pc(-b.dd).trim()}`);
  return { more: b.year > a.year, deeper: b.dd - a.dd };
});
/** The slots as they are, plus one holding of the fund for all their idle money. */
function pooled(slots: { v: number[]; spare: Float64Array }, fund: On, rate: number[]) {
  let sh = 0, cash = 0, moves = 0; // cash: what the fund has made so far, less its costs and what is in it
  const v = slots.v.map((x, k) => {
    const b = fund.bar[k];
    if (b && k) {
      const has = sh * b.o, want = rate[k - 1] * 252 > 0.01 ? slots.spare[k] + cash + has : 0, d = want - has;
      if (Math.abs(d) > slots.v[k - 1] / 30 || (want === 0 && has > 0)) { sh += d / b.o; cash -= d + Math.abs(d) * COST; moves++; }
    }
    return x + cash + sh * (Number.isNaN(fund.close[k]) ? 0 : fund.close[k]);
  });
  return { v, moves };
}
const one = GROUPS.filter((g) => g.to === END).map((g) => {
  const cal = bars.get(g.market)!.map((b) => b.d).filter((d) => d >= (g.from > '2007-06-01' ? g.from : '2007-06-01') && d < g.to), names = g.syms.map((s) => on(s, cal)), ir = new Map(bars.get('^IRX')!.map((b) => [b.d, b.raw])); let r = 0;
  const rate = cal.map((d) => { const x = ir.get(d); if (x !== undefined && x >= 0 && x < 25) r = x; return r / 100 / 252; }), slots = run(names, on(g.market, cal), cal, cal.map(() => 0), g.fill, 'today'), f = pooled(slots, on('BIL', cal), rate);
  const a = score(cal, slots.v), b = score(cal, f.v);
  console.log(`  one holding, ${g.name.padEnd(28)} ${pc(b.year - a.year).trim()} a year (halves ${pc(b.h1 - a.h1).trim()}, ${pc(b.h2 - a.h2).trim()}), from ${(a.year * 100).toFixed(2)}% to ${(b.year * 100).toFixed(2)}%; drop ${pc(-a.dd).trim()} to ${pc(-b.dd).trim()}; ${(f.moves / (cal.length / 252)).toFixed(0)} fund trades a year`);
  return b.year > a.year && b.h1 - a.h1 >= -0.0005 && b.h2 - a.h2 >= -0.0005 && b.dd - a.dd <= 0.005;
});
const okA = bills.length === 5 && bills.every((x) => x.more && x.deeper <= 0.005);
const bx = bars.get('BOXX')!, first = bx.findIndex((b) => b.d.slice(0, 7) > bx[0].d.slice(0, 7)), bc = bx.slice(first).filter((b) => b.d < END), days = bc.map((b) => b.d);
const ir = new Map(bars.get('^IRX')!.map((b) => [b.d, b.raw])); let lastRate = 0, grow = 1;
const tb = days.map((d) => { const v = grow, x = ir.get(d); if (x !== undefined) lastRate = x; grow *= 1 + lastRate / 100 / 252; return v; });
const box = score(days, bc.map((b) => b.c)), price = score(days, bc.map((b) => b.raw)), rateYear = score(days, tb).year;
const okB = Math.abs(box.year - rateYear) <= 0.003 && price.dd <= 0.005 && Math.abs(box.year - price.year) <= 0.001, p2 = (x: number) => `${(x * 100).toFixed(2)}%`;
console.log(`  BOXX ${days[0]} to ${days.at(-1)}: ${p2(box.year)} a year (price alone ${p2(price.year)}), T-bill rate ${p2(rateYear)}, worst drop ${p2(price.dd)}; first and second half ${p2(box.h1)}, ${p2(box.h2)}`);
const okC = one.length === 5 && one.every(Boolean);
console.log(`  a ${okA ? 'holds' : 'FAILS'}, b ${okB ? 'holds' : 'FAILS'}, c ${okC ? 'holds' : 'FAILS'} -> every slot on its own ${okA && okB ? 'PASSES' : 'does not pass'}; one holding ${okC && okB ? 'PASSES' : 'does not pass'}`);
await Bun.write(join(import.meta.dir, '..', 'data', 'stock-upgrade-test.json'), JSON.stringify({ ts: Date.now(), cost: COST, results: out }, null, 1));
