// Could a few well-known day-trading rules on SPY or QQQ beat just holding them? 5-minute bars from Alpaca's market data
// API (full-market SIP feed, adjusted for splits and dividends) from January 2016, regular hours only (9:30-16:00 New
// York). Every rule is flat by the close, takes at most one idea a day and was fixed before any result was seen:
//   open_to_close   buy at the open, sell at the close, every day (the baseline for "being in during the day")
//   orb30           opening-range breakout: the first 5-minute close above (or below) the 9:30-10:00 range enters at
//                   the next bar's open, the stop is the other side of the range, otherwise out at the close
//   orb30_long      the same, long breakouts only
//   momo_last30     intraday momentum (Gao, Han, Li & Zhou 2018): the return from the prior close to 10:00 picks the
//                   side for the last 30 minutes of the day
//   momo_last30_long the same, only when that return is positive
//   vwap_trend      long while a 5-minute close (from 10:00) is above the session's VWAP, flat below it, out at the close
//   gap_fade        after a gap down of 0.5% or more, buy the open and sell the close
// Costs: no commission, 1 bp of slippage a side (SPY and QQQ quote a one-cent spread on a ~$500-700 price, so a
// market order gives up well under 1 bp; 1 bp covers that plus the sell-side SEC fee). 0 and 2.5 bp are shown too.
// Short trades ignore borrow cost. Options are not modelled (no history of option prices here).
//   bun scripts/daytrade-test.ts            (--refresh: download again even if the cache is fresh)
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const DIR = join(import.meta.dir, '..', 'data', 'stocks', 'intraday');
const OUT = join(import.meta.dir, '..', 'data', 'daytrade-test.json');
const REFRESH = process.argv.includes('--refresh');
const SYMBOLS = ['SPY', 'QQQ'];
const START = '2016-01-01';
const SPLIT = '2021-01-01'; // the two halves reported separately
const COST = 0.0001, COSTS = [0, 0.0001, 0.00025];

// ---- data ------------------------------------------------------------------------------------------------------------
type Raw = [number, number, number, number, number, number, number]; // t (s), o, h, l, c, v, vw
type Bar = { m: number; o: number; h: number; l: number; c: number; v: number; vw: number }; // m: New York minute of day
type Day = { d: string; bars: Bar[] };

async function download(sym: string): Promise<Raw[]> {
  const key = process.env.APCA_API_KEY_ID, secret = process.env.APCA_API_SECRET_KEY;
  if (!key || !secret) throw new Error('APCA_API_KEY_ID / APCA_API_SECRET_KEY are not set (run from the AXON folder so Bun loads .env)');
  const H = { 'APCA-API-KEY-ID': key, 'APCA-API-SECRET-KEY': secret };
  const end = new Date(Date.now() - 20 * 60_000).toISOString(); // the free plan refuses the latest 15 minutes of SIP
  const out: Raw[] = [];
  let page: string | undefined;
  do {
    const u = new URL('https://data.alpaca.markets/v2/stocks/bars');
    for (const [k, v] of Object.entries({ symbols: sym, timeframe: '5Min', start: `${START}T00:00:00Z`, end, feed: 'sip', adjustment: 'all', limit: '10000' })) u.searchParams.set(k, v);
    if (page) u.searchParams.set('page_token', page);
    const r = await fetch(u, { headers: H });
    if (!r.ok) throw new Error(`${sym}: HTTP ${r.status} ${await r.text()}`);
    const j: any = await r.json();
    for (const b of j.bars?.[sym] ?? []) out.push([Date.parse(b.t) / 1000, b.o, b.h, b.l, b.c, b.v, b.vw]);
    page = j.next_page_token ?? undefined;
    if (process.stdout.isTTY) process.stdout.write(`\r${sym}: ${out.length} bars`);
    await Bun.sleep(350);
  } while (page);
  console.log(`${sym}: ${out.length} bars downloaded`);
  return out;
}
async function load(sym: string): Promise<Raw[]> {
  mkdirSync(DIR, { recursive: true });
  const f = join(DIR, `${sym}-5m.json`);
  if (!REFRESH && existsSync(f) && Date.now() - statSync(f).mtimeMs < 20 * 3_600_000) return JSON.parse(await Bun.file(f).text());
  const b = await download(sym);
  await Bun.write(f, JSON.stringify(b));
  return b;
}

/** New York's UTC offset in minutes for a UTC date. Regular hours (13:30-21:00 UTC) never straddle a DST switch. */
const offsets = new Map<string, number>();
const nyFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', hourCycle: 'h23' });
function nyOffset(utcDate: string) {
  let o = offsets.get(utcDate);
  if (o == null) { o = (Number(nyFmt.format(new Date(`${utcDate}T15:00:00Z`))) - 15) * 60; offsets.set(utcDate, o); }
  return o;
}
/** The exchange calendar (Alpaca): each trading day's closing minute, 960 normally and 780 on half days. */
async function calendar(): Promise<Map<string, number>> {
  mkdirSync(DIR, { recursive: true });
  const f = join(DIR, 'calendar.json');
  let rows: { date: string; close: string }[];
  if (!REFRESH && existsSync(f) && Date.now() - statSync(f).mtimeMs < 20 * 3_600_000) rows = JSON.parse(await Bun.file(f).text());
  else {
    const H = { 'APCA-API-KEY-ID': process.env.APCA_API_KEY_ID ?? '', 'APCA-API-SECRET-KEY': process.env.APCA_API_SECRET_KEY ?? '' };
    const r = await fetch(`https://paper-api.alpaca.markets/v2/calendar?start=${START}&end=${new Date().toISOString().slice(0, 10)}`, { headers: H });
    if (!r.ok) throw new Error(`calendar: HTTP ${r.status}`);
    rows = ((await r.json()) as any[]).map((x) => ({ date: x.date, close: x.close }));
    await Bun.write(f, JSON.stringify(rows));
  }
  return new Map(rows.map((x) => { const [h, m] = x.close.split(':').map(Number); return [x.date, h * 60 + m]; }));
}

function toDays(raw: Raw[], cal: Map<string, number>): Day[] {
  const days: Day[] = [];
  for (const [t, o, h, l, c, v, vw] of raw) {
    const utc = new Date(t * 1000), ud = utc.toISOString().slice(0, 10);
    const m = utc.getUTCHours() * 60 + utc.getUTCMinutes() + nyOffset(ud);
    const shut = cal.get(ud);
    if (shut == null || m < 570 || m >= shut) continue; // regular session only (half days close at 13:00)
    const last = days[days.length - 1];
    const bar = { m, o, h, l, c, v, vw: vw || c };
    if (last?.d === ud) last.bars.push(bar); else days.push({ d: ud, bars: [bar] });
  }
  // a day needs its opening bar and most of the session (half days close at 13:00 with 42 bars)
  return days.filter((x) => x.bars[0].m === 570 && x.bars.length >= 40);
}

// ---- rules -----------------------------------------------------------------------------------------------------------
type Fill = { side: 1 | -1; entry: number; exit: number };
type Rule = (day: Day, prevClose: number) => Fill[];
const close = (b: Bar[]) => b[b.length - 1].c;

/** First 5-minute close outside the 9:30-10:00 range; stop at the other side; out at the close. */
const orb = (longOnly: boolean): Rule => ({ bars }) => {
  const first = bars.filter((b) => b.m < 600);
  if (first.length < 6) return [];
  const hi = Math.max(...first.map((b) => b.h)), lo = Math.min(...first.map((b) => b.l));
  for (let i = first.length; i < bars.length - 1; i++) {
    const side = bars[i].c > hi ? 1 : bars[i].c < lo && !longOnly ? -1 : 0;
    if (!side) continue;
    const entry = bars[i + 1].o, stop = side === 1 ? lo : hi;
    for (let j = i + 1; j < bars.length; j++) {
      const b = bars[j];
      if (side === 1 && b.l <= stop) return [{ side, entry, exit: Math.min(b.o, stop) }];
      if (side === -1 && b.h >= stop) return [{ side, entry, exit: Math.max(b.o, stop) }];
    }
    return [{ side, entry, exit: close(bars) }];
  }
  return [];
};

/** Prior close to 10:00 picks the side for the last 30 minutes. */
const momo = (longOnly: boolean): Rule => ({ bars }, pc) => {
  const at10 = bars.filter((b) => b.m < 600).pop();
  if (!at10 || at10.m !== 595 || bars.length < 12) return [];
  const r = at10.c / pc - 1;
  if (r === 0 || (longOnly && r < 0)) return [];
  const k = bars.length - 6; // the bar that starts 30 minutes before the close
  return [{ side: r > 0 ? 1 : -1, entry: bars[k].o, exit: close(bars) }];
};

const RULES: Record<string, Rule> = {
  open_to_close: ({ bars }) => [{ side: 1, entry: bars[0].o, exit: close(bars) }],
  orb30: orb(false),
  orb30_long: orb(true),
  momo_last30: momo(false),
  momo_last30_long: momo(true),
  vwap_trend: ({ bars }) => {
    const fills: Fill[] = []; let pv = 0, vol = 0, entry = 0;
    for (let i = 0; i < bars.length - 1; i++) {
      pv += bars[i].vw * bars[i].v; vol += bars[i].v;
      if (bars[i].m < 595 || !vol) continue; // decide from the 10:00 close on
      const want = bars[i].c > pv / vol;
      if (want && !entry) entry = bars[i + 1].o;
      else if (!want && entry) { fills.push({ side: 1, entry, exit: bars[i + 1].o }); entry = 0; }
    }
    if (entry) fills.push({ side: 1, entry, exit: close(bars) });
    return fills;
  },
  gap_fade: ({ bars }, pc) => (bars[0].o / pc - 1 <= -0.005 ? [{ side: 1, entry: bars[0].o, exit: close(bars) }] : []),
};

// ---- simulation ------------------------------------------------------------------------------------------------------
const net = (f: Fill, c: number) => (f.side === 1 ? (f.exit * (1 - c)) / (f.entry * (1 + c)) : (f.entry * (1 - c)) / (f.exit * (1 + c))) - 1;

type Stats = { days: number; trades: number; win: number; avgBps: number; total: number; cagr: number; maxDD: number; daysIn: number };
function stats(daily: number[], trades: number[], years: number): Stats {
  let eq = 1, peak = 1, dd = 0, daysIn = 0;
  for (const r of daily) { if (r !== 0) daysIn++; eq *= 1 + r; peak = Math.max(peak, eq); dd = Math.min(dd, eq / peak - 1); }
  const wins = trades.filter((x) => x > 0).length;
  return {
    days: daily.length, trades: trades.length, win: trades.length ? wins / trades.length : 0,
    avgBps: trades.length ? (trades.reduce((s, x) => s + x, 0) / trades.length) * 1e4 : 0,
    total: eq - 1, cagr: eq ** (1 / years) - 1, maxDD: dd, daysIn: daily.length ? daysIn / daily.length : 0,
  };
}

/** Daily returns and per-trade returns of a rule over a run of days (the first day only supplies a prior close). */
function run(days: Day[], rule: Rule | 'hold', c: number) {
  const daily: number[] = [], trades: number[] = [];
  for (let i = 1; i < days.length; i++) {
    const pc = close(days[i - 1].bars);
    if (rule === 'hold') { daily.push(close(days[i].bars) / pc - 1); continue; }
    let r = 1;
    for (const f of rule(days[i], pc)) { const x = net(f, c); trades.push(x); r *= 1 + x; }
    daily.push(r - 1);
  }
  return { daily, trades };
}

const pct = (x: number, d = 1) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(d)}%`;
const pad = (s: string | number, n: number) => String(s).padStart(n);

const cal = await calendar();
const report: any = { generated: new Date().toISOString(), start: START, split: SPLIT, cost: COST, costs: COSTS, symbols: {} };
for (const sym of SYMBOLS) {
  const days = toDays(await load(sym), cal);
  const first = days.filter((x) => x.d < SPLIT), second = days.filter((x) => x.d >= SPLIT);
  // the second half starts with the last day of the first so its first day has a prior close
  const halves = { all: days, first, second: [first[first.length - 1], ...second] };
  const years = (xs: Day[]) => (xs.length - 1) / 252;
  const rows: any[] = [];
  for (const name of ['hold', ...Object.keys(RULES)]) {
    const rule = name === 'hold' ? 'hold' : RULES[name];
    const row: any = { rule: name };
    for (const [k, xs] of Object.entries(halves)) { const r = run(xs, rule, COST); row[k] = stats(r.daily, r.trades, years(xs)); }
    row.byCost = Object.fromEntries(COSTS.map((c) => { const r = run(days, rule, c); return [c * 1e4, stats(r.daily, r.trades, years(days)).cagr]; }));
    const byYear: Record<string, number> = {};
    for (const y of [...new Set(days.map((x) => x.d.slice(0, 4)))]) {
      const i0 = days.findIndex((x) => x.d.startsWith(y)), xs = days.filter((x) => x.d.startsWith(y));
      const r = run(i0 > 0 ? [days[i0 - 1], ...xs] : xs, rule, COST);
      byYear[y] = r.daily.reduce((e, x) => e * (1 + x), 1) - 1;
    }
    row.byYear = byYear;
    rows.push(row);
  }
  report.symbols[sym] = { from: days[0].d, to: days[days.length - 1].d, days: days.length, rows };

  const hold = rows[0];
  console.log(`\n${sym}  ${days[0].d} → ${days[days.length - 1].d}  (${days.length} sessions, ${COST * 1e4} bp a side)`);
  console.log(`${'rule'.padEnd(17)}${pad('trades', 7)}${pad('win', 6)}${pad('avg/trade', 10)}${pad('per yr', 8)}${pad('worst DD', 9)}${pad('16-20/yr', 9)}${pad('21-26/yr', 9)}${pad('0bp/yr', 8)}${pad('2.5bp/yr', 9)}  beats hold?`);
  for (const r of rows) {
    const a = r.all, beat = r.rule === 'hold' ? '' : r.first.cagr > hold.first.cagr && r.second.cagr > hold.second.cagr ? 'both halves' : r.all.cagr > hold.all.cagr ? 'overall only' : 'no';
    console.log(`${r.rule.padEnd(17)}${pad(r.rule === 'hold' ? '—' : a.trades, 7)}${pad(r.rule === 'hold' ? '—' : pct(a.win, 0), 6)}${pad(r.rule === 'hold' ? '—' : `${a.avgBps.toFixed(1)}bp`, 10)}${pad(pct(a.cagr), 8)}${pad(pct(a.maxDD, 0), 9)}${pad(pct(r.first.cagr), 9)}${pad(pct(r.second.cagr), 9)}${pad(pct(r.byCost[0]), 8)}${pad(pct(r.byCost[2.5]), 9)}  ${beat}`);
  }
}
await Bun.write(OUT, JSON.stringify(report, null, 1));
console.log(`\nwrote ${OUT}`);
