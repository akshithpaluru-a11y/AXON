// Two questions about the stock bot (server/broker/equity-trend.ts), which holds each name while it closes above its
// 200-day average and gives every name its own slot:
//   A. Can the exit be calmer? It flips on a single close a cent below the line. Tried: a band around the line (sell only
//      1, 2 or 3% below, buy back only as far above), and looking only on the last trading day of the week or month.
//   B. Is a "top 3" worth anything? Once a month, out of the names above their line, hold only the 3 (or 5, or 10)
//      strongest: by return over the last 12 months without the latest one, or simply by how far above the line they are.
//      A name that closes below its line is still sold at the next open. Compared with holding every name above its line,
//      and with 500 runs that pick 3 of the same names at random.
// Daily bars adjusted for dividends, decisions at the close, fills at the next open, 5 bps a side, idle cash at the T-bill rate.
//
// Groups: SPY and QQQ from 2000; 13 US index and sector ETFs from 2000; the 30 biggest US stocks of 2009 from 2010 (a list
// fixed before the years it is tested on); 16 single-country ETFs from 2000, which no test here had used.
//
// Decided before any result was seen (Dec 25 2026):
//   A. A calmer exit goes live if, against today's rule, it makes as much or more a year in at least 4 of the 5 groups and
//      in both halves of at least 3, its worst drop is no more than 2 points deeper in any group, and its neighbours point
//      the same way (1 and 3% for the 2% band; week for month and month for week). The 2% band is the main candidate.
//   B. "Top 3" is called better only if it makes more a year than holding every name above its line in both halves of all
//      three groups with more than one name, and beats 95 of 100 random picks in at least two of them. If it does not, the
//      picks list says so and the bot keeps buying every name.
// What came of it: B failed (top 3 beat 28, 57 and 86% of random picks). In A the 2% band and the month end passed; the band was
// the main candidate, and reading the rule monthly would leave a crash alone for up to a month, so the band went on to:
//   C. Years no stock test here had read, decided before running it: six stock indexes before 2000 (S&P 500 from 1950, Nasdaq
//      Composite from 1971, Nikkei 225 from 1965, FTSE 100 from 1984, DAX from 1988, Hang Seng from 1987), prices without
//      dividends, filled at the next close because old opens are missing. The 2% band goes live only if it makes at least as
//      much a year as today's rule in 4 of the 6 and on average, with a worst drop no more than 2 points deeper on average.
//   D. Not a pass rule, a look at how fragile A is: the same comparison with the line at 150, 175, 225 and 250 days.
// C failed: as good or better in 3 of 6 (FTSE, DAX and barely Hang Seng; worse on the S&P 500, Nasdaq and Nikkei), +0.2% a year on
// average with worst drops 2 points deeper (S&P 500: 17% became 34%). D: the gain shrinks to about nothing at some lengths. So the
// bot's rule stays as it is, and its 32 names are all bought alike. Do not tune the band on the same years to make it pass.
//   bun scripts/stock-picks-test.ts            (--refresh: download again even if the cache is fresh)
//   bun scripts/stock-picks-test.ts --old      (C and D)
import { join } from 'node:path';
import { loadDaily, type Bar } from './lib/daily-stocks';
import { rng } from './lib/rng';

const REFRESH = process.argv.includes('--refresh'), OLD = process.argv.includes('--old'), SLIP = 0.0005, N = 200, YEAR = 252, MONTH = 21;
const ETFS = ['SPY', 'QQQ', 'DIA', 'IWM', 'XLK', 'XLF', 'XLE', 'XLV', 'XLY', 'XLP', 'XLI', 'XLU', 'XLB'];
const BIG2009 = ['XOM', 'MSFT', 'WMT', 'GOOGL', 'AAPL', 'JNJ', 'PG', 'IBM', 'JPM', 'GE', 'BRK-B', 'CVX', 'T', 'WFC', 'KO',
  'PFE', 'CSCO', 'ORCL', 'BAC', 'HPQ', 'INTC', 'PM', 'MRK', 'PEP', 'ABT', 'VZ', 'QCOM', 'SLB', 'COP', 'GS'];
const COUNTRIES = ['EWA', 'EWC', 'EWD', 'EWG', 'EWH', 'EWI', 'EWJ', 'EWK', 'EWL', 'EWM', 'EWN', 'EWP', 'EWQ', 'EWS', 'EWU', 'EWW'];

const INDEXES = [['^GSPC', 'S&P 500', '1950-01-03'], ['^IXIC', 'Nasdaq Composite', '1971-02-05'], ['^N225', 'Nikkei 225', '1965-01-05'],
  ['^FTSE', 'FTSE 100', '1984-01-03'], ['^GDAXI', 'DAX', '1988-01-04'], ['^HSI', 'Hang Seng', '1987-01-02']] as const;

type Series = { sym: string; b: Bar[]; i: Int32Array; line: Float64Array };
const bars = new Map<string, Bar[]>();
for (const s of [...new Set([...ETFS, ...BIG2009, ...COUNTRIES, '^IRX', ...(OLD ? INDEXES.map((x) => x[0]) : [])])]) bars.set(s, await loadDaily(s, REFRESH));
const today = new Date().toISOString().slice(0, 10);
const calendar = (from: string) => bars.get('SPY')!.map((x) => x.d).filter((d) => d >= from && d < today);
/** Each name's bar index on every day of the calendar (the last one before it when it did not trade; -1 before it existed). */
function series(sym: string, cal: string[], n = N): Series {
  const b = bars.get(sym)!, i = new Int32Array(cal.length).fill(-1), line = new Float64Array(b.length).fill(NaN);
  let sum = 0;
  for (let k = 0; k < b.length; k++) { sum += b[k].c; if (k >= n) sum -= b[k - n].c; if (k >= n - 1) line[k] = sum / n; }
  let j = -1;
  for (let k = 0; k < cal.length; k++) { while (j + 1 < b.length && b[j + 1].d <= cal[k]) j++; i[k] = j; }
  return { sym, b, i, line };
}
function rates(cal: string[]) {
  const m = new Map(bars.get('^IRX')!.map((b) => [b.d, b.raw])); let last = 0;
  return cal.map((d) => { const r = m.get(d); if (r !== undefined && r >= 0 && r < 25) last = r; return last / 100 / YEAR; });
}
const week = (d: string) => Math.floor((Date.parse(d) / 86_400_000 + 3) / 7); // Monday-based week number
const lastOf = (cal: string[], key: (d: string) => string | number) => cal.map((d, k) => k + 1 < cal.length && key(d) !== key(cal[k + 1]));

type Curve = { v: number[]; flips: number };
/** Every name in its own equal slot, in or out by the rule, as the bot runs it. */
function slots(uni: Series[], cal: string[], rate: number[], rule: { band: number; when: boolean[] | null; fill?: 'c' }): Curve {
  const total = new Float64Array(cal.length); let flips = 0;
  for (const x of uni) {
    let cash = 1 / uni.length, sh = 0, want = false;
    for (let k = 0; k < cal.length; k++) {
      const i = x.i[k], traded = i >= 0 && x.b[i].d === cal[k];
      if (k) cash *= 1 + rate[k - 1];
      if (traded && want !== sh > 0) {
        const o = x.b[i][rule.fill ?? 'o'];
        if (want) { sh = cash / (o * (1 + SLIP)); cash = 0; } else { cash = sh * o * (1 - SLIP); sh = 0; }
        flips++;
      }
      if (traded && !Number.isNaN(x.line[i]) && (!rule.when || rule.when[k])) {
        const c = x.b[i].c, l = x.line[i];
        if (c > l * (1 + rule.band)) want = true; else if (c < l * (1 - rule.band)) want = false;
      }
      total[k] += cash + (i >= 0 ? sh * x.b[i].c : 0);
    }
  }
  return { v: [...total], flips };
}
type Rank = 'momentum' | 'distance' | 'random' | 'all';
/** One pot: at each month end pick K of the names above their line, equal shares, from the next open. */
function picks(uni: Series[], cal: string[], rate: number[], ends: boolean[], rank: Rank, K: number, rand: () => number = Math.random): Curve {
  let cash = 1, flips = 0, target: Map<Series, number> | null = null;
  const sh = new Map<Series, number>(), out = new Set<Series>(), v: number[] = [];
  const price = (x: Series, k: number, f: 'o' | 'c') => { const b = x.b[x.i[k]]; return b.d === cal[k] ? b[f] : b.c; };
  for (let k = 0; k < cal.length; k++) {
    if (k) cash *= 1 + rate[k - 1];
    if (target) {
      let eq = cash; for (const [x, n] of sh) eq += n * price(x, k, 'o');
      const names = new Set([...sh.keys(), ...target.keys()]), moves = [...names].map((x) => ({ x, d: (target!.get(x) ?? 0) * eq * (1 - 2 * SLIP) - (sh.get(x) ?? 0) * price(x, k, 'o') }));
      for (const { x, d } of moves.sort((a, b) => a.d - b.d)) { // sells first
        const o = price(x, k, 'o'); cash -= d + Math.abs(d) * SLIP;
        const n = (sh.get(x) ?? 0) + d / o; if (target.has(x)) sh.set(x, n); else sh.delete(x);
        flips++;
      }
      target = null; out.clear();
    } else for (const x of out) { cash += (sh.get(x) ?? 0) * price(x, k, 'o') * (1 - SLIP); sh.delete(x); out.delete(x); flips++; }
    for (const x of sh.keys()) { const i = x.i[k]; if (x.b[i].c < x.line[i]) out.add(x); }
    if (ends[k]) {
      const ok = uni.filter((x) => { const i = x.i[k]; return i >= YEAR && x.b[i].c > x.line[i]; });
      const score = (x: Series) => { const i = x.i[k]; return rank === 'momentum' ? x.b[i - MONTH].c / x.b[i - YEAR].c : rank === 'distance' ? x.b[i].c / x.line[i] : rand(); };
      const chosen = rank === 'all' ? ok : ok.map((x) => [score(x), x] as const).sort((a, b) => b[0] - a[0]).slice(0, K).map((y) => y[1]);
      const w = 1 / Math.max(rank === 'all' ? 3 : K, chosen.length);
      target = new Map(chosen.map((x) => [x, w]));
    }
    let eq = cash; for (const [x, n] of sh) eq += n * price(x, k, 'c');
    v.push(eq);
  }
  return { v, flips };
}

const yrs = (cal: string[], a: number, b: number) => (Date.parse(cal[b]) - Date.parse(cal[a])) / 86_400_000 / 365.25;
function score(cal: string[], c: Curve) {
  const e = c.v.length - 1, m = e >> 1, g = (a: number, b: number) => (c.v[b] / c.v[a]) ** (1 / yrs(cal, a, b)) - 1;
  let peak = 0, dd = 0; for (const x of c.v) { peak = Math.max(peak, x); dd = Math.max(dd, 1 - x / peak); }
  return { year: g(0, e), h1: g(0, m), h2: g(m, e), dd, flips: c.flips / yrs(cal, 0, e) };
}
type Score = ReturnType<typeof score>;
const pc = (x: number) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`.padStart(8);
const line = (name: string, s: Score, extra = '') => console.log(`  ${name.padEnd(34)}${pc(s.year)}${pc(-s.dd)}${pc(s.h1)}${pc(s.h2)}${s.flips.toFixed(1).padStart(9)}${extra}`);

const GROUPS = [
  { name: 'SPY', syms: ['SPY'], from: '2000-01-03' }, { name: 'QQQ', syms: ['QQQ'], from: '2000-03-01' },
  { name: '13 US ETFs', syms: ETFS, from: '2000-01-03' }, { name: '30 biggest stocks of 2009', syms: BIG2009, from: '2010-01-04' },
  { name: '16 country ETFs', syms: COUNTRIES, from: '2000-01-03' },
];
if (OLD) {
  console.log(`C. indexes before 2000: today's rule and the 2% band (no dividends, so every line is a few points a year low)\n  ${''.padEnd(34)}  a year    drop 1st half 2nd half trades/yr`);
  const d = INDEXES.map(([sym, name, from]) => {
    const cal = bars.get(sym)!.map((b) => b.d).filter((x) => x >= from && x < '2000-01-01'), uni = [series(sym, cal)], rate = rates(cal), b0 = uni[0].b[uni[0].i[0]].c;
    line(`${name} from ${cal[0]}: hold`, score(cal, { v: cal.map((_, k) => uni[0].b[uni[0].i[k]].c / b0), flips: 0 }));
    const [a, b, lo, hi] = [0, 0.02, 0.01, 0.03].map((band) => score(cal, slots(uni, cal, rate, { band, when: null, fill: 'c' })));
    line('  today: any close', a); line('  2% band', b, `   (1%: ${pc(lo.year).trim()}, 3%: ${pc(hi.year).trim()})`);
    return { year: b.year - a.year, deeper: b.dd - a.dd };
  });
  const mean = (f: (x: (typeof d)[number]) => number) => d.reduce((s, x) => s + f(x), 0) / d.length, n = d.filter((x) => x.year >= 0).length;
  console.log(`  2% band: as good or better in ${n}/6, average ${pc(mean((x) => x.year)).trim()} a year, worst drop ${pc(mean((x) => x.deeper)).trim()} deeper -> ${n >= 4 && mean((x) => x.year) >= 0 && mean((x) => x.deeper) <= 0.02 ? 'PASSES' : 'does not pass'}`);
  console.log('D. what the 2% band adds a year (and to the worst drop) with the line at other lengths');
  for (const g of GROUPS) {
    const cal = calendar(g.from), rate = rates(cal);
    console.log(`  ${g.name.padEnd(28)}${[150, 175, 200, 225, 250].map((n2) => { const uni = g.syms.map((s) => series(s, cal, n2)), [a, b] = [0, 0.02].map((band) => score(cal, slots(uni, cal, rate, { band, when: null }))); return `${n2}: ${pc(b.year - a.year).trim()} (${pc(b.dd - a.dd).trim()})`.padEnd(22); }).join('')}`);
  }
  process.exit(0);
}
const A = [['today: any close', 0, null], ['1% band', 0.01, null], ['2% band', 0.02, null], ['3% band', 0.03, null], ['week end only', 0, 'week'], ['month end only', 0, 'month']] as const;
const out: Record<string, unknown> = {}, all: { group: string; a: Score[]; b: { all: Score; top3: Score; beat: number } | null }[] = [];
for (const g of GROUPS) {
  const cal = calendar(g.from), uni = g.syms.map((s) => series(s, cal)), rate = rates(cal), ends = lastOf(cal, (d) => d.slice(0, 7)), weeks = lastOf(cal, week);
  console.log(`\n${g.name}, ${cal[0]} to ${cal.at(-1)}\n  ${''.padEnd(34)}  a year    drop 1st half 2nd half trades/yr`);
  const hold = (syms: Series[]) => { const live = syms.filter((x) => x.i[0] >= 0); return { v: cal.map((_, k) => live.reduce((s, x) => s + x.b[x.i[k]].c / x.b[x.i[0]].c, 0) / live.length), flips: 0 }; };
  line('hold SPY', score(cal, hold([series('SPY', cal)]))); if (uni.length > 1) line('hold them all', score(cal, hold(uni)));
  const a = A.map(([name, band, w]) => { const s = score(cal, slots(uni, cal, rate, { band, when: w === 'week' ? weeks : w === 'month' ? ends : null })); line(name, s); return s; });
  let b: (typeof all)[number]['b'] = null;
  if (uni.length > 1) {
    const every = score(cal, picks(uni, cal, rate, ends, 'all', 0)); line('every name above its line', every);
    const row: Record<string, Score> = {};
    for (const rank of ['momentum', 'distance'] as const) for (const K of [3, 5, 10]) line(`top ${K} by ${rank}`, row[`${rank}${K}`] = score(cal, picks(uni, cal, rate, ends, rank, K)));
    const r = rng(20261225), luck = Array.from({ length: 500 }, () => score(cal, picks(uni, cal, rate, ends, 'random', 3, r)).year).sort((x, y) => x - y);
    const beat = (s: Score) => luck.filter((x) => x < s.year).length / luck.length;
    console.log(`  random 3: middle ${pc(luck[250])}, 1 in 20 above ${pc(luck[475])}; top 3 by momentum beats ${(beat(row.momentum3) * 100).toFixed(0)}%, by distance ${(beat(row.distance3) * 100).toFixed(0)}%`);
    b = { all: every, top3: row.momentum3, beat: beat(row.momentum3) };
    out[g.name] = { a, every, row, luck: [luck[25], luck[250], luck[475]] };
  } else out[g.name] = { a };
  all.push({ group: g.name, a, b });
}

console.log('\nA. calmer exits against today');
const verdict = A.slice(1).map(([name], j) => {
  const s = all.map((g) => ({ d: g.a[j + 1].year - g.a[0].year, halves: g.a[j + 1].h1 >= g.a[0].h1 && g.a[j + 1].h2 >= g.a[0].h2, deeper: g.a[j + 1].dd - g.a[0].dd }));
  const better = s.filter((x) => x.d >= 0).length, halves = s.filter((x) => x.halves).length, deepest = Math.max(...s.map((x) => x.deeper));
  const ok = better >= 4 && halves >= 3 && deepest <= 0.02;
  console.log(`  ${name.padEnd(16)} a year: ${s.map((x) => pc(x.d)).join('')} | as good in ${better}/5, both halves ${halves}/5, deepest extra drop ${pc(deepest)} -> ${ok ? 'meets the bar' : 'fails'}`);
  return { name, ok, leans: better >= 3 };
});
const v = Object.fromEntries(verdict.map((x) => [x.name, x]));
console.log(`  2% band: ${v['2% band'].ok && v['1% band'].leans && v['3% band'].leans ? 'PASSES' : 'does not pass'}; week: ${v['week end only'].ok && v['month end only'].leans ? 'PASSES' : 'does not pass'}; month: ${v['month end only'].ok && v['week end only'].leans ? 'PASSES' : 'does not pass'}`);
const many = all.filter((g) => g.b);
const halves = many.every((g) => g.b!.top3.h1 > g.b!.all.h1 && g.b!.top3.h2 > g.b!.all.h2), luck = many.filter((g) => g.b!.beat >= 0.95).length;
console.log(`B. top 3 by momentum: better in both halves of every group: ${halves ? 'yes' : 'no'}; beats 95% of random picks in ${luck}/3 groups -> ${halves && luck >= 2 ? 'PASSES' : 'does not pass'}`);
await Bun.write(join(import.meta.dir, '..', 'data', 'stock-picks-test.json'), JSON.stringify({ ts: Date.now(), slippage: SLIP, results: out }, null, 1));
