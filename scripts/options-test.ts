// Do the day-trade rules make money as same-day (0DTE) SPY options instead of shares?
// SPX and SPY follow the same index (SPX is about 10 x SPY). Alpaca has price history for SPY options but not for SPX
// index options, so SPY stands in. Data: Alpaca 5-minute bars of real SPY option trades from February 2024 (where its
// option history starts), plus as-traded (raw) SPY 5-minute bars to pick strikes. Every trading day in that window
// has a same-day SPY expiry.
// The rules are the day-trade test's (scripts/daytrade-test.ts), acting on 5-minute bar boundaries: open_to_close,
// orb30, orb30_long, momo_last30, momo_last30_long, vwap_trend, gap_fade. The orb stop is checked on 5-minute closes
// and exits at the next bar's open, because an option's price at the moment SPY touched the stop is not known.
// A long signal buys a call and a short signal buys a put, expiring that day, at the money (nearest dollar strike) or
// $2 out of the money. Fills are trade prices: the entry bar's open (or the first trade within 10 minutes), the exit
// bar's open, and for a hold to the close the day's last trade (intrinsic value if nothing traded after 15:50).
// There are no bid/ask quotes on this plan, so each side pays a cost per contract-share on top of the trade price.
// SPY 0DTE quotes a one-cent spread near the money and trade prints land on both sides of it, so the default is half
// a cent each way; $0, $0.01 and $0.03 are computed too. Cheap out-of-the-money options are very sensitive to this.
// Account results risk a fixed share of the account on each trade's premium, the most an option buyer can lose.
// Benchmarks over the same days: holding SPY, and holding the 2x and 3x S&P 500 funds SSO and UPRO (real prices).
//   bun scripts/options-test.ts        (--refresh re-downloads SPY bars; option days are cached for good)
import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { alpacaHeaders, calendar, loadBars, toDays, type Raw } from './lib/intraday';
import { RULES, occ, optBars, price, optRet, shareRet, type OptDay, type Trade } from './lib/options-sim';

const OPT_DIR = join(import.meta.dir, '..', 'data', 'stocks', 'options', 'SPY');
const OUT = join(import.meta.dir, '..', 'data', 'options-test.json');
const REFRESH = process.argv.includes('--refresh');
const START = '2024-02-01';
const COST = 0.005, COSTS = [0, 0.005, 0.01, 0.03];
const SHARE_COST = 0.0001;                  // the day-trade test's 1 bp a side for shares
const FRACTIONS = [0.02, 0.1];              // share of the account put into each trade's premium
const BAND = 4;                             // strikes fetched beyond the day's low and high
const VARIANTS = { atm: 0, otm2: 2 } as const;

// ---- option data -----------------------------------------------------------------------------------------------------
async function getJson(u: URL): Promise<any> {
  for (let attempt = 0; attempt < 6; attempt++) {
    const r = await fetch(u, { headers: alpacaHeaders() });
    if (r.status === 429 || r.status >= 500) { await Bun.sleep(1500 * (attempt + 1)); continue; }
    if (!r.ok) throw new Error(`HTTP ${r.status} ${await r.text()}`);
    return r.json();
  }
  throw new Error(`gave up after retries: ${u.pathname}`);
}

/** Every call and put from strike lo to hi expiring on day d, 5-minute bars. Past days never change, so the cache
 *  is kept for good and only widened when a later run needs strikes outside it. */
async function optionDay(d: string, lo: number, hi: number): Promise<OptDay> {
  const f = join(OPT_DIR, `${d}.json`);
  if (existsSync(f)) {
    const c: OptDay = JSON.parse(await Bun.file(f).text());
    if (c.lo <= lo && c.hi >= hi) return c;
    lo = Math.min(lo, c.lo); hi = Math.max(hi, c.hi);
  }
  const syms: string[] = [];
  for (let k = lo; k <= hi; k++) syms.push(occ(d, 'C', k), occ(d, 'P', k));
  const bars: Record<string, Raw[]> = {};
  let page: string | undefined;
  do {
    const u = new URL('https://data.alpaca.markets/v1beta1/options/bars');
    for (const [k, v] of Object.entries({ symbols: syms.join(','), timeframe: '5Min', start: `${d}T13:00:00Z`, end: `${d}T21:30:00Z`, limit: '10000' })) u.searchParams.set(k, v);
    if (page) u.searchParams.set('page_token', page);
    const j = await getJson(u);
    for (const [s, list] of Object.entries<any[]>(j.bars ?? {})) for (const b of list) (bars[s] ??= []).push([Date.parse(b.t) / 1000, b.o, b.h, b.l, b.c, b.v, b.vw]);
    page = j.next_page_token ?? undefined;
  } while (page);
  const out = { lo, hi, bars };
  await Bun.write(f, JSON.stringify(out));
  return out;
}

/** Daily closes of a fund (adjusted for dividends), keyed by date. */
async function dailyCloses(sym: string, start: string): Promise<Map<string, number>> {
  const u = new URL('https://data.alpaca.markets/v2/stocks/bars');
  for (const [k, v] of Object.entries({ symbols: sym, timeframe: '1Day', start: `${start}T00:00:00Z`, end: new Date(Date.now() - 20 * 60_000).toISOString(), feed: 'sip', adjustment: 'all', limit: '10000' })) u.searchParams.set(k, v);
  const j = await getJson(u);
  return new Map((j.bars?.[sym] ?? []).map((b: any) => [String(b.t).slice(0, 10), b.c]));
}

// ---- stats -----------------------------------------------------------------------------------------------------------
type Acct = { total: number; cagr: number; maxDD: number; worstDay: number };
function account(daily: number[]): Acct {
  let eq = 1, peak = 1, dd = 0, worst = 0;
  for (const r of daily) { eq *= 1 + r; peak = Math.max(peak, eq); dd = Math.min(dd, eq / peak - 1); worst = Math.min(worst, r); }
  return { total: eq - 1, cagr: daily.length ? eq ** (252 / daily.length) - 1 : 0, maxDD: dd, worstDay: worst };
}
const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s.length ? (s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2) : 0; };
const curve = (daily: number[]) => { let e = 1; return daily.map((r) => +(e *= 1 + r).toFixed(5)); };

// ---- run -------------------------------------------------------------------------------------------------------------
const cal = await calendar(REFRESH);
const today = new Date().toISOString().slice(0, 10);
const all = toDays(await loadBars('SPY', '2024-01-02', 'raw', REFRESH), cal).filter((x) => x.d < today);
const i0 = all.findIndex((x) => x.d >= START);
if (i0 < 1) throw new Error('not enough SPY history before the start date');
const days = all.slice(i0);

mkdirSync(OPT_DIR, { recursive: true });
const opt = new Map<string, OptDay>();
for (let i = 0; i < days.length; i += 4) {
  const chunk = days.slice(i, i + 4);
  await Promise.all(chunk.map(async (x) => {
    const lo = Math.floor(Math.min(...x.bars.map((b) => b.l))) - BAND, hi = Math.ceil(Math.max(...x.bars.map((b) => b.h))) + BAND;
    opt.set(x.d, await optionDay(x.d, lo, hi));
  }));
  if (process.stdout.isTTY) process.stdout.write(`\roption days: ${Math.min(i + 4, days.length)}/${days.length}`);
}
console.log(`\noption days loaded: ${days.length} (${days[0].d} → ${days[days.length - 1].d})`);

// validation: put-call parity at the open, and the last trade against intrinsic value at expiry
const parity: number[] = [], expiry: number[] = [];
let withOpts = 0;
for (const x of days) {
  const od = opt.get(x.d)!, s = x.bars[0].o, k = Math.round(s), closeM = cal.get(x.d)!;
  const c = optBars(od, occ(x.d, 'C', k)), p = optBars(od, occ(x.d, 'P', k));
  if (c.length && p.length) withOpts++;
  const c0 = c.find((b) => b.m === 570), p0 = p.find((b) => b.m === 570);
  if (c0 && p0) parity.push(Math.abs(c0.o - p0.o - (s - k)));
  const last = c[c.length - 1], sc = x.bars[x.bars.length - 1].c;
  if (last && last.m >= closeM - 10) expiry.push(Math.abs(last.c - Math.max(0, sc - k)));
}

const prevClose = (i: number) => all[i0 + i - 1].bars[all[i0 + i - 1].bars.length - 1].c;
const rows: any[] = [];
const curves: Record<string, number[]> = {};
for (const [name, rule] of Object.entries(RULES)) {
  for (const [variant, otm] of Object.entries(VARIANTS)) {
    const trades: (Trade & { dayIdx: number })[] = [];
    let signals = 0;
    days.forEach((x, i) => {
      for (const sig of rule(x, prevClose(i))) {
        signals++;
        const t = price(x, opt.get(x.d)!, sig, otm, cal.get(x.d)!);
        if (t) trades.push({ ...t, dayIdx: i });
      }
    });
    const dailyOf = (f: (t: Trade) => number) => {
      const d = new Array(days.length).fill(0);
      for (const t of trades) d[t.dayIdx] = (1 + d[t.dayIdx]) * (1 + f(t)) - 1;
      return d as number[];
    };
    const years = [...new Set(days.map((x) => x.d.slice(0, 4)))];
    const id = `${name}:${variant}`;
    // everything that depends on the cost assumption, for each cost level
    const byCost = Object.fromEntries(COSTS.map((c) => {
      const rets = trades.map((t) => optRet(t, c)), n = rets.length;
      const sum = rets.reduce((x, v) => x + v, 0);
      const top5 = [...rets].sort((x, y) => y - x).slice(0, 5).reduce((x, v) => x + v, 0);
      const acct = Object.fromEntries(FRACTIONS.map((f) => [f, account(dailyOf((t) => f * optRet(t, c)))]));
      const byYear: Record<string, { trades: number; avg: number; acct: Record<number, number> }> = {};
      for (const y of years) {
        const r = trades.filter((t) => t.d.startsWith(y)).map((t) => optRet(t, c));
        const yearOf = (f: number) => account(dailyOf((t) => f * optRet(t, c)).filter((_, i) => days[i].d.startsWith(y))).total;
        byYear[y] = { trades: r.length, avg: r.length ? r.reduce((x, v) => x + v, 0) / r.length : 0, acct: Object.fromEntries(FRACTIONS.map((f) => [f, yearOf(f)])) };
      }
      for (const f of FRACTIONS) curves[`${id}@${f}@${c}`] = curve(dailyOf((t) => f * optRet(t, c)));
      return [c, {
        win: n ? rets.filter((r) => r > 0).length / n : 0, avg: n ? sum / n : 0,
        avgNoTop5: n > 5 ? (sum - top5) / (n - 5) : 0,               // the average without the five best trades
        median: median(rets), best: n ? Math.max(...rets) : 0, worst: n ? Math.min(...rets) : 0,
        wipeouts: n ? rets.filter((r) => r <= -0.9).length / n : 0, acct, byYear,
      }];
    }));
    rows.push({
      id, rule: name, variant, signals, trades: trades.length,
      premiumPct: median(trades.map((t) => t.pin / t.s)), settled: trades.filter((t) => t.settled).length,
      byCost, shares: account(dailyOf((t) => shareRet(t, SHARE_COST))),
      recent: trades.slice(-12).reverse().map((t) => ({ d: t.d, side: t.side, k: t.k, inM: t.inM, outM: t.outM, pin: t.pin, pout: t.pout })),
    });
  }
}

// benchmarks on the same days: SPY, SSO (2x) and UPRO (3x), adjusted daily closes
const bench: Record<string, Acct & { daily: number[]; byYear: Record<string, number> }> = {};
const prevDay = all[i0 - 1].d;
for (const sym of ['SPY', 'SSO', 'UPRO']) {
  const cl = await dailyCloses(sym, prevDay);
  const daily: number[] = [];
  let prev = cl.get(prevDay);
  for (const x of days) { const c = cl.get(x.d); daily.push(prev && c ? c / prev - 1 : 0); if (c) prev = c; }
  const byYear: Record<string, number> = {};
  for (const y of [...new Set(days.map((x) => x.d.slice(0, 4)))]) byYear[y] = account(daily.filter((_, i) => days[i].d.startsWith(y))).total;
  bench[sym] = { ...account(daily), daily, byYear };
  curves[`hold:${sym}`] = curve(daily);
}

const report = {
  generated: new Date().toISOString(), underlying: 'SPY', from: days[0].d, to: days[days.length - 1].d, days: days.length,
  daysWithOptions: withOpts, cost: COST, costs: COSTS, shareCost: SHARE_COST, fractions: FRACTIONS,
  validation: { parityMedian: median(parity), parityDays: parity.length, expiryMedian: median(expiry), expiryDays: expiry.length },
  hold: Object.fromEntries(Object.entries(bench).map(([k, v]) => [k, { total: v.total, cagr: v.cagr, maxDD: v.maxDD, worstDay: v.worstDay, byYear: v.byYear }])),
  dates: days.map((x) => x.d), curves, rows,
};
await Bun.write(OUT, JSON.stringify(report));

const pct = (x: number, d = 1) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(d)}%`;
const pad = (s: string | number, n: number) => String(s).padStart(n);
console.log(`\nSPY 0DTE options ${report.from} → ${report.to}: ${days.length} sessions, ${withOpts} with at-the-money option trades`);
console.log(`checks: put-call parity at 9:30 off by a median $${report.validation.parityMedian.toFixed(3)} (${parity.length} days); last trade vs intrinsic at expiry off by $${report.validation.expiryMedian.toFixed(3)} (${expiry.length} days)`);
for (const [k, v] of Object.entries(report.hold)) console.log(`hold ${k.padEnd(5)} ${pct(v.cagr)} a year, worst drawdown ${pct(v.maxDD, 0)}, worst day ${pct(v.worstDay)}`);
const head = `${'rule'.padEnd(17)}${pad('strike', 7)}${pad('trades', 7)}${pad('win', 6)}${pad('avg', 8)}${pad('no top5', 9)}${pad('median', 8)}${pad('wiped', 7)}${pad('2%/yr', 9)}${pad('2% DD', 7)}${pad('10%/yr', 9)}${pad('10% DD', 8)}${pad('shares/yr', 10)}`;
for (const c of COSTS) {
  console.log(`\ncost $${c.toFixed(3)} a share each way`);
  console.log(head);
  for (const r of rows) {
    const x = r.byCost[c], a2 = x.acct[FRACTIONS[0]], a10 = x.acct[FRACTIONS[1]];
    console.log(`${r.rule.padEnd(17)}${pad(r.variant, 7)}${pad(r.trades, 7)}${pad(pct(x.win, 0), 6)}${pad(pct(x.avg), 8)}${pad(pct(x.avgNoTop5), 9)}${pad(pct(x.median), 8)}${pad(pct(x.wipeouts, 0), 7)}${pad(pct(a2.cagr), 9)}${pad(pct(a2.maxDD, 0), 7)}${pad(pct(a10.cagr), 9)}${pad(pct(a10.maxDD, 0), 8)}${pad(pct(r.shares.cagr), 10)}`);
  }
}
console.log(`\nwrote ${OUT}`);
