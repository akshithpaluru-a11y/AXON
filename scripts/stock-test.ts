// Could a few well-known swing rules on US stocks and ETFs beat just holding SPY or QQQ? Daily bars from Yahoo (adjusted
// for splits and dividends, so every return here includes dividends), signals at the close, orders at the next open,
// which is what someone placing their own orders after work can do. Four rules, fixed in advance to limit data mining:
//   trend200        hold while the close is above the 200-day average, sell when it closes below
//   dip_rsi2        buy a short dip inside an uptrend: close above the 200-day average and 2-day RSI under 10;
//                   sell when the close gets back above the 5-day average, or after 10 days
//   breakout_sma50  buy the first close above the prior 100-day high (above the 200-day average too), stop 3 ATR(20)
//                   below the signal close, sell when the close drops under the 50-day average
//   breakout_6R     the same entry and stop, a resting sell 6x the risk above, at most 60 days
// on four universes: SPY alone, QQQ alone, 13 index and sector ETFs (5 equal slots) and roughly the 30 largest US
// stocks at the end of 2009 (10 equal slots, from 2010, a list fixed before the years it is tested on). Idle cash earns
// the 13-week T-bill rate, about what a brokerage money-market fund pays. 5 bps slippage a side, no commission, no tax.
//   bun scripts/stock-test.ts            (--refresh: download again even if the cache is fresh)
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const DIR = join(import.meta.dir, '..', 'data', 'stocks');
const REFRESH = process.argv.includes('--refresh');
const SLIP = 0.0005;
const DAY = 86_400_000;

const ETFS = ['SPY', 'QQQ', 'DIA', 'IWM', 'XLK', 'XLF', 'XLE', 'XLV', 'XLY', 'XLP', 'XLI', 'XLU', 'XLB'];
// roughly the 30 largest US companies by market value at the end of 2009 (Google as its class A shares today)
const BIG2009 = ['XOM', 'MSFT', 'WMT', 'GOOGL', 'AAPL', 'JNJ', 'PG', 'IBM', 'JPM', 'GE', 'BRK-B', 'CVX', 'T', 'WFC', 'KO',
  'PFE', 'CSCO', 'ORCL', 'BAC', 'HPQ', 'INTC', 'PM', 'MRK', 'PEP', 'ABT', 'VZ', 'QCOM', 'SLB', 'COP', 'GS'];
const TBILL = '^IRX';

// ---- data ------------------------------------------------------------------------------------------------------------
type Bar = { d: string; o: number; h: number; l: number; c: number; raw: number };
async function download(sym: string): Promise<Bar[]> {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?period1=0&period2=${Math.floor(Date.now() / 1000)}&interval=1d&events=div,splits&includeAdjustedClose=true`;
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!r.ok) throw new Error(`${sym}: HTTP ${r.status}`);
  const res = ((await r.json()) as any).chart?.result?.[0];
  if (!res?.timestamp) throw new Error(`${sym}: no data`);
  const q = res.indicators.quote[0], adj: (number | null)[] = res.indicators.adjclose?.[0]?.adjclose ?? q.close;
  const out: Bar[] = [];
  for (let i = 0; i < res.timestamp.length; i++) {
    const c = q.close[i], a = adj[i];
    if (c == null || a == null || !(c > 0)) continue;
    const f = a / c, o = (q.open[i] ?? c) * f, h = (q.high[i] ?? c) * f, l = (q.low[i] ?? c) * f;
    // Yahoo stamps a day at the 9:30 New York open, which is the same date in UTC
    out.push({ d: new Date(res.timestamp[i] * 1000).toISOString().slice(0, 10), o, h: Math.max(o, h, a), l: Math.min(o, l, a), c: a, raw: c });
  }
  return out;
}
async function load(sym: string): Promise<Bar[]> {
  mkdirSync(DIR, { recursive: true });
  const f = join(DIR, `${sym.replace(/[^A-Z0-9-]/gi, '_')}.json`);
  if (!REFRESH && existsSync(f) && Date.now() - statSync(f).mtimeMs < 20 * 3_600_000) return JSON.parse(await Bun.file(f).text());
  const b = await download(sym);
  await Bun.write(f, JSON.stringify(b));
  await Bun.sleep(400);
  return b;
}

// ---- indicators ------------------------------------------------------------------------------------------------------
const sma = (c: number[], n: number) => { const o = new Array<number>(c.length).fill(NaN); let s = 0; for (let i = 0; i < c.length; i++) { s += c[i]; if (i >= n) s -= c[i - n]; if (i >= n - 1) o[i] = s / n; } return o; };
function rsi(c: number[], n: number) {
  const o = new Array<number>(c.length).fill(NaN); let g = 0, l = 0;
  for (let i = 1; i < c.length; i++) {
    const d = c[i] - c[i - 1], up = Math.max(d, 0), dn = Math.max(-d, 0);
    if (i <= n) { g += up / n; l += dn / n; } else { g = (g * (n - 1) + up) / n; l = (l * (n - 1) + dn) / n; }
    if (i >= n) o[i] = l === 0 ? 100 : 100 - 100 / (1 + g / l);
  }
  return o;
}
function atr(b: Bar[], n: number) {
  const o = new Array<number>(b.length).fill(NaN); let a = 0;
  for (let i = 1; i < b.length; i++) {
    const tr = Math.max(b[i].h - b[i].l, Math.abs(b[i].h - b[i - 1].c), Math.abs(b[i].l - b[i - 1].c));
    if (i <= n) { a += tr / n; if (i === n) o[i] = a; } else { a = (a * (n - 1) + tr) / n; o[i] = a; }
  }
  return o;
}
const priorHigh = (b: Bar[], n: number) => b.map((_, i) => { if (i < n) return NaN; let m = -Infinity; for (let j = i - n; j < i; j++) m = Math.max(m, b[j].h); return m; });

type Series = { sym: string; b: Bar[]; at: Map<string, number>; c: number[]; sma200: number[]; sma50: number[]; sma5: number[]; rsi2: number[]; atr20: number[]; hi100: number[] };
function series(sym: string, b: Bar[]): Series {
  const c = b.map((x) => x.c);
  return { sym, b, at: new Map(b.map((x, i) => [x.d, i])), c, sma200: sma(c, 200), sma50: sma(c, 50), sma5: sma(c, 5), rsi2: rsi(c, 2), atr20: atr(b, 20), hi100: priorHigh(b, 100) };
}

// ---- rules -----------------------------------------------------------------------------------------------------------
type Entry = { score: number; stop?: number; target?: number };
type Pos = { sym: string; shares: number; entry: number; entryD: string; stop?: number; target?: number; days: number; last: number };
type Rule = { name: string; entry(x: Series, i: number): Entry | null; exit(x: Series, i: number, p: Pos): boolean; maxDays?: number };
const up200 = (x: Series, i: number) => x.c[i] > x.sma200[i];
const breakout = (x: Series, i: number) => i > 0 && up200(x, i) && x.c[i] > x.hi100[i] && !(x.c[i - 1] > x.hi100[i - 1]) && x.atr20[i] > 0;
const RULES: Rule[] = [
  { name: 'trend200', entry: (x, i) => (up200(x, i) ? { score: 0 } : null), exit: (x, i) => x.c[i] < x.sma200[i] },
  { name: 'dip_rsi2', entry: (x, i) => (up200(x, i) && x.rsi2[i] < 10 ? { score: -x.rsi2[i] } : null), exit: (x, i) => x.c[i] > x.sma5[i], maxDays: 10 },
  { name: 'breakout_sma50', entry: (x, i) => (breakout(x, i) ? { score: x.c[i] / x.sma200[i], stop: x.c[i] - 3 * x.atr20[i] } : null), exit: (x, i) => x.c[i] < x.sma50[i] },
  { name: 'breakout_6R', entry: (x, i) => (breakout(x, i) ? { score: x.c[i] / x.sma200[i], stop: x.c[i] - 3 * x.atr20[i], target: x.c[i] + 18 * x.atr20[i] } : null), exit: () => false, maxDays: 60 },
];

// ---- portfolio simulation --------------------------------------------------------------------------------------------
type Trade = { sym: string; entryD: string; exitD: string; ret: number; days: number; why: string };
type Curve = { d: string[]; v: number[]; invested: number[] };
function simulate(rule: Rule, uni: Series[], slots: number, cal: string[], rate: (d: string) => number) {
  let cash = 1;
  const pos: Pos[] = [], trades: Trade[] = [], curve: Curve = { d: [], v: [], invested: [] };
  let pendingIn: { x: Series; e: Entry }[] = [];
  const pendingOut = new Set<Pos>();
  const bySym = new Map(uni.map((x) => [x.sym, x]));
  const close = (p: Pos, px: number, d: string, why: string) => {
    cash += p.shares * px;
    trades.push({ sym: p.sym, entryD: p.entryD, exitD: d, ret: px / p.entry - 1, days: p.days, why });
    pos.splice(pos.indexOf(p), 1); pendingOut.delete(p);
  };
  for (let k = 0; k < cal.length; k++) {
    const d = cal[k];
    if (k > 0) cash *= 1 + rate(cal[k - 1]) / 100 / 252;
    // sells decided at yesterday's close go at today's open
    for (const p of [...pendingOut]) { const x = bySym.get(p.sym)!, i = x.at.get(d); if (i !== undefined) close(p, x.b[i].o * (1 - SLIP), d, 'rule'); }
    // buys decided at yesterday's close, best score first, each an equal share of yesterday's equity
    if (pendingIn.length) {
      const eq = cash + pos.reduce((s, p) => s + p.shares * p.last, 0);
      for (const { x, e } of pendingIn.sort((a, b) => b.e.score - a.e.score)) {
        if (pos.length >= slots || pos.some((p) => p.sym === x.sym)) continue;
        const i = x.at.get(d); if (i === undefined) continue;
        const o = x.b[i].o;
        if (e.stop !== undefined && o <= e.stop) continue; // opened below the stop: no trade
        const alloc = Math.min(cash, eq / slots); if (alloc <= 1e-9) continue;
        const px = o * (1 + SLIP);
        cash -= alloc;
        pos.push({ sym: x.sym, shares: alloc / px, entry: px, entryD: d, stop: e.stop, target: e.target, days: 0, last: o });
      }
      pendingIn = [];
    }
    // resting stop and target orders during the day; the stop is assumed to come first
    for (const p of [...pos]) {
      const x = bySym.get(p.sym)!, i = x.at.get(d); if (i === undefined) continue;
      const b = x.b[i], fresh = p.entryD === d;
      if (p.stop !== undefined && !fresh && b.o <= p.stop) close(p, b.o * (1 - SLIP), d, 'stop');
      else if (p.stop !== undefined && b.l <= p.stop) close(p, p.stop * (1 - SLIP), d, 'stop');
      else if (p.target !== undefined && !fresh && b.o >= p.target) close(p, b.o * (1 - SLIP), d, 'target');
      else if (p.target !== undefined && b.h >= p.target) close(p, p.target * (1 - SLIP), d, 'target');
    }
    // at the close: mark to market, decide tomorrow's sells and buys
    for (const p of pos) {
      const x = bySym.get(p.sym)!, i = x.at.get(d); if (i === undefined) continue;
      p.last = x.c[i]; p.days++;
      if (rule.exit(x, i, p) || (rule.maxDays !== undefined && p.days >= rule.maxDays)) pendingOut.add(p);
    }
    for (const x of uni) {
      if (pos.some((p) => p.sym === x.sym)) continue;
      const i = x.at.get(d); if (i === undefined || Number.isNaN(x.sma200[i])) continue;
      const e = rule.entry(x, i); if (e) pendingIn.push({ x, e });
    }
    const held = pos.reduce((s, p) => s + p.shares * p.last, 0);
    curve.d.push(d); curve.v.push(cash + held); curve.invested.push(held / (cash + held));
  }
  for (const p of [...pos]) trades.push({ sym: p.sym, entryD: p.entryD, exitD: cal.at(-1)!, ret: (p.last * (1 - SLIP)) / p.entry - 1, days: p.days, why: 'still_open' });
  return { curve, trades };
}
/** Buy equal amounts of every ticker trading on the first day and hold (dividends reinvested through the adjusted closes). */
function buyHold(uni: Series[], cal: string[]): Curve {
  const live = uni.filter((x) => x.at.has(cal[0]));
  const base = live.map((x) => x.c[x.at.get(cal[0])!]), last = [...base];
  const v = cal.map((d) => { live.forEach((x, j) => { const i = x.at.get(d); if (i !== undefined) last[j] = x.c[i]; }); return live.reduce((s, _, j) => s + last[j] / base[j], 0) / live.length; });
  return { d: cal, v, invested: cal.map(() => 1) };
}

// ---- scoring ---------------------------------------------------------------------------------------------------------
const years = (a: string, b: string) => (Date.parse(b) - Date.parse(a)) / DAY / 365.25;
const cagr = (c: Curve, from = 0, to = c.v.length - 1) => (c.v[to] / c.v[from]) ** (1 / years(c.d[from], c.d[to])) - 1;
function maxDD(c: Curve) { let peak = -Infinity, dd = 0; for (const v of c.v) { peak = Math.max(peak, v); dd = Math.max(dd, 1 - v / peak); } return dd; }
const idx = (c: Curve, d: string) => { const i = c.d.findIndex((x) => x >= d); return i < 0 ? c.d.length - 1 : i; };
const BEARS: [string, string, string][] = [
  ['2000-02', '2000-03-24', '2002-10-09'], ['2008', '2007-10-09', '2009-03-09'], ['2020 crash', '2020-02-19', '2020-03-23'],
  ['2022', '2022-01-03', '2022-10-12'], ['2025 tariffs', '2025-02-19', '2025-04-08'],
];
function score(c: Curve, trades: Trade[] | null) {
  const mid = Math.floor(c.v.length / 2), yrs = years(c.d[0], c.d.at(-1)!);
  const bears: Record<string, number | null> = {};
  for (const [name, a, b] of BEARS) bears[name] = a < c.d[0] ? null : c.v[idx(c, b)] / c.v[idx(c, a)] - 1;
  const closed = trades?.filter((t) => t.why !== 'still_open') ?? [];
  return {
    cagr: cagr(c), dd: maxDD(c), h1: cagr(c, 0, mid), h2: cagr(c, mid), split: c.d[mid], bears,
    invested: c.invested.reduce((s, x) => s + x, 0) / c.invested.length, final: c.v.at(-1)! / c.v[0],
    trades: trades ? { perYear: trades.length / yrs, avgDays: closed.reduce((s, t) => s + t.days, 0) / (closed.length || 1),
      win: closed.filter((t) => t.ret > 0).length / (closed.length || 1), avgRet: closed.reduce((s, t) => s + t.ret, 0) / (closed.length || 1),
      why: closed.reduce<Record<string, number>>((m, t) => ((m[t.why] = (m[t.why] ?? 0) + 1), m), {}) } : null,
  };
}

// ---- run -------------------------------------------------------------------------------------------------------------
const all = new Map<string, Series>();
for (const s of [...ETFS, ...BIG2009]) all.set(s, series(s, await load(s)));
const irx = await load(TBILL);
const rates = new Map(irx.map((b) => [b.d, b.raw]));
let lastRate = 0;
const rate = (d: string) => { const r = rates.get(d); if (r !== undefined && r >= 0 && r < 25) lastRate = r; return lastRate; };

// data check: a one-day drop over 25% in a big stock is usually a spin-off the prices were not adjusted for
console.log('one-day drops over 25% (open or close against the previous close), from 2009:');
const artifacts: string[] = [];
for (const s of BIG2009) {
  const b = all.get(s)!.b;
  for (let i = 1; i < b.length; i++) {
    if (b[i].d < '2009-06-01') continue;
    const r = Math.min(b[i].o, b[i].c) / b[i - 1].c - 1;
    if (r < -0.25) { console.log(`  ${s} ${b[i].d} ${(r * 100).toFixed(0)}%`); artifacts.push(`${s} ${b[i].d}`); }
  }
}
if (!artifacts.length) console.log('  none');

const spy = all.get('SPY')!;
const calendar = (from: string) => spy.b.map((x) => x.d).filter((d) => d >= from);
const UNIVERSES = [
  { name: 'SPY alone', syms: ['SPY'], slots: 1, from: '2000-01-03' },
  { name: 'QQQ alone', syms: ['QQQ'], slots: 1, from: '2000-01-03' },
  { name: '13 ETFs, 5 slots', syms: ETFS, slots: 5, from: '2000-01-03' },
  { name: '30 big stocks of 2009, 10 slots', syms: BIG2009, slots: 10, from: '2010-01-04' },
];
const pct = (x: number | null | undefined, w = 7) => (x == null ? '—' : `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`).padStart(w);
const results: Record<string, unknown>[] = [];
for (const u of UNIVERSES) {
  const cal = calendar(u.from), uni = u.syms.map((s) => all.get(s)!);
  const rows: [string, ReturnType<typeof score>][] = [
    ['hold SPY', score(buyHold([spy], cal), null)],
    ['hold QQQ', score(buyHold([all.get('QQQ')!], cal), null)],
  ];
  if (u.syms.length > 1) rows.push([`hold all ${u.syms.length} equally`, score(buyHold(uni, cal), null)]);
  for (const r of RULES) { const s = simulate(r, uni, u.slots, cal, rate); rows.push([r.name, score(s.curve, s.trades)]); }
  console.log(`\n${u.name}: ${cal[0]} to ${cal.at(-1)} (halves split ${rows[0][1].split})`);
  console.log(['', 'per year', 'max drop', '1st half', '2nd half', ...BEARS.map((b) => b[0]), 'invested', 'trades/yr', 'days held', 'win%', 'avg trade'].map((h, j) => (j ? h.padStart(9) : h.padEnd(22))).join(' '));
  for (const [name, s] of rows) {
    console.log([name.padEnd(22), pct(s.cagr, 9), pct(-s.dd, 9), pct(s.h1, 9), pct(s.h2, 9), ...BEARS.map((b) => pct(s.bears[b[0]], 9)),
      pct(s.invested, 9).replace('+', ''), (s.trades ? s.trades.perYear.toFixed(1) : '—').padStart(9), (s.trades ? s.trades.avgDays.toFixed(0) : '—').padStart(9),
      (s.trades ? `${(s.trades.win * 100).toFixed(0)}%` : '—').padStart(9), (s.trades ? pct(s.trades.avgRet, 9) : '—'.padStart(9))].join(' '));
    results.push({ universe: u.name, from: cal[0], to: cal.at(-1), row: name, ...s });
  }
}
console.log(`\nidle cash earned the 13-week T-bill rate (${TBILL}); the 2009 stock list is from memory, roughly the 30 largest then`);
await Bun.write(join(import.meta.dir, '..', 'data', 'stock-test.json'), JSON.stringify({ ts: Date.now(), slippage: SLIP, artifacts, results }, null, 1));
