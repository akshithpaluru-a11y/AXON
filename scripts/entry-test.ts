// Do the two live long strategies (breakout_week, momentum_24h) miss their best trades by insisting on a limit order?
// Today an entry rests as a buy limit at the signal's closing price for one hour. If the price runs off without coming
// back, the trade is missed, and a breakout that never looks back could be exactly the one worth having. This replays
// both over two years of 1h bars on every coin (as scripts/exit-test.ts did for exits) and swaps only the entry:
//   - today's entry (limit at the signal close, good for 1 bar), and the same left resting for 2, 4 or 8 bars
//   - a market order at the next bar's open, also with 10 bps of slippage instead of 3 for thin coins
//   - today's limit first, then a market order if it has not filled after an hour; also only when the price has run
//     less than 0.25R or 0.5R from the signal
//   - a lower limit, 0.25R or 0.5R under the signal close, left for 4 bars: a better price, more misses
// Everything else is the live setup: the signal's own stop and take-profit prices, the profit-lock time exit, fees, and
// funding at 0.01% per 8 hours. A limit fills only when a bar trades below it. The market filter is read at the signal, and
// a signal it refuses opens nothing, so the next one on that coin can trade (as live). Account returns use the live caps
// (scripts/lib/account.ts).
//
// Decided before the first run: an entry is only worth switching to if it beats today's average R in BOTH halves of the
// history and for BOTH strategies, makes more total R on at least 24 of 40 coins, and its worst drop with the live caps
// is no more than 2 points deeper. Eleven entries are compared, so the best one is flattered a little by luck.
//   bun scripts/entry-test.ts            (--check: also confirm the entries the backtester knows match it trade for trade)
import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Candle } from '../shared/types';
import { backtest, DEFAULT_BT, WINDOW, type SignalCache } from '../server/trading/backtest';
import { strategyById } from '../server/trading/strategies';
import { HISTORY_COINS, loadHistory } from '../server/trading/history';
import { EXEC, SLIPPAGE_BPS, TIME_EXIT } from '../server/trading/exec-config';
import { afterTimeStop } from '../shared/timeexit';
import { account } from './lib/account';

const H = 3_600_000;
const DB = join(import.meta.dir, '..', 'data', 'axon.db');
const IDS = ['breakout_week', 'momentum_24h'];
const FUNDING_PER_H = 0.0001 / 8;
const SHARDS = 4; // half the cores: the live bot runs on this machine too
const CHECK = process.argv.includes('--check');

function liveParams(id: string): Record<string, number> {
  const s = strategyById.get(id)!;
  if (!existsSync(DB)) return s.defaults;
  const db = new Database(DB, { readonly: true });
  const r = db.query('SELECT params FROM strategies WHERE id=?').get(id) as { params: string } | null;
  db.close();
  return r?.params ? { ...s.defaults, ...JSON.parse(r.params) } : s.defaults;
}

// ---- entries -------------------------------------------------------------------------------------------------------
/** ttl: bars the limit rests (0 = straight to market). below: limit this many R under the signal close.
 *  chase: after the limit expires, buy at the next open if it is less than this many R above the signal close. */
type Entry = { name: string; ttl: number; below: number; chase: number | null; slipBps: number };
const E = (name: string, ttl: number, o: Partial<Entry> = {}): Entry => ({ name, ttl, below: 0, chase: null, slipBps: SLIPPAGE_BPS, ...o });
const ENTRIES: Entry[] = [
  E('today: limit, 1 bar', 1), E('limit, 2 bars', 2), E('limit, 4 bars', 4), E('limit, 8 bars', 8),
  E('market at next open', 0), E('market, 10 bps slippage', 0, { slipBps: 10 }),
  E('limit 1 bar, then market', 1, { chase: Infinity }), E('then market if < 0.5R away', 1, { chase: 0.5 }), E('then market if < 0.25R away', 1, { chase: 0.25 }),
  E('limit 0.25R lower, 4 bars', 4, { below: 0.25 }), E('limit 0.5R lower, 4 bars', 4, { below: 0.5 }),
];
const slip = SLIPPAGE_BPS / 1e4, maker = EXEC.makerFee, taker = EXEC.takerFee;
const pad = TIME_EXIT.pad ?? maker + taker + 2 * slip;
type Trade = { id: string; asset: string; sigT: number; entryT: number; exitT: number; r: number; stopFrac: number; why: string };
type Pos = { entry: number; entryFee: number; risk: number; stop: number; target: number; idx: number; maxBars: number; t: number; sigT: number; locked: boolean };
type Sig = NonNullable<SignalCache[number]>;

const openAt = (entry: number, entryFee: number, s: Sig, i: number, t: number, sigT: number): Pos | null =>
  entry - s.stop > 0 ? { entry, entryFee, risk: entry - s.stop, stop: s.stop, target: s.target, idx: i, maxBars: s.maxBars, t, sigT, locked: false } : null;

/** One bar of an open long, in the backtester's order: stop, take-profit, time exit. A limit fill cannot also take profit
 *  on its fill bar (the high may have come first); a market fill at the open can. Returns the result once closed. */
function step(p: Pos, bar: Candle, i: number, limitFillBar: boolean, funding: number): { r: number; why: string } | null {
  const done = (exit: number, fee: number, why: string) =>
    ({ r: (exit - p.entry - p.entry * p.entryFee - exit * fee - p.entry * funding * ((bar.t - p.t) / H)) / p.risk, why });
  if (bar.o <= p.stop) return done(bar.o * (1 - slip), taker, p.locked ? 'profit_lock' : 'stop');
  if (bar.l <= p.stop) return done(p.stop * (1 - slip), taker, p.locked ? 'profit_lock' : 'stop');
  if (!limitFillBar && bar.h > p.target) return done(p.target, maker, 'target');
  const v = afterTimeStop(TIME_EXIT, { short: false, entry: p.entry, stop: p.stop, price: bar.c, held: i - p.idx, maxHold: p.maxBars, pad });
  if (v.close) return done(bar.c * (1 - slip), taker, 'time_stop');
  if (v.stop !== p.stop) { p.stop = v.stop; p.locked = true; }
  return null;
}

/** One coin, one strategy, one entry: one position at a time, and no new signal while an order is waiting. */
function run(id: string, asset: string, b: Candle[], minBars: number, sigs: SignalCache, e: Entry, funding: number, gate: (t: number) => boolean) {
  const out: Trade[] = [], missed: number[] = []; // missed: index of the signal bar
  let pos: Pos | null = null, pend: { s: Sig; at: number; close: number; limit: number } | null = null;
  const buySlip = e.slipBps / 1e4;
  for (let i = minBars; i < b.length; i++) {
    const bar = b[i];
    let limitFill = false;
    if (pend && !pos) {
      const { s, at, close, limit } = pend, waited = i - at; // 1 on the bar right after the signal
      if (waited <= e.ttl) {
        if (bar.l < limit) { pos = openAt(limit, maker, s, i, bar.t, b[at].t); limitFill = true; pend = null; }
        else if (waited === e.ttl && e.chase === null) { missed.push(at); pend = null; }
      } else { // the limit has expired (or there never was one): market at this bar's open
        if (e.ttl === 0 || bar.o < close + e.chase! * (close - s.stop)) pos = openAt(bar.o * (1 + buySlip), taker, s, i, bar.t, b[at].t);
        else missed.push(at);
        pend = null;
      }
    }
    if (pos) {
      const x = step(pos, bar, i, limitFill, funding);
      if (x) { out.push({ id, asset, sigT: pos.sigT, entryT: pos.t, exitT: bar.t, stopFrac: pos.risk / pos.entry, ...x }); pos = null; }
    }
    if (!pos && !pend) {
      const s = sigs[i];
      if (s && s.direction !== 'short' && gate(bar.t)) pend = { s, at: i, close: bar.c, limit: bar.c - e.below * (bar.c - s.stop) };
    }
  }
  return { trades: out, missed };
}

/** What one missed signal would have made bought at market on the next bar's open. */
function wouldHaveMade(id: string, asset: string, b: Candle[], at: number, s: Sig): Trade | null {
  if (at + 1 >= b.length) return null;
  const p = openAt(b[at + 1].o * (1 + slip), taker, s, at + 1, b[at + 1].t, b[at].t);
  if (p) for (let i = at + 1; i < b.length; i++) { const x = step(p, b[i], i, false, FUNDING_PER_H); if (x) return { id, asset, sigT: p.sigT, entryT: p.t, exitT: b[i].t, stopFrac: p.risk / p.entry, ...x }; }
  return null;
}

// ---- history and market breadth (every worker needs all coins for the breadth) -------------------------------------
const bars = new Map<string, Candle[]>();
for (const a of HISTORY_COINS) { const b = loadHistory(a, '1h'); if (b.length > 1000) bars.set(a, b); }
const coins = bars.size;
const breadth = new Map<number, { up: number; n: number }>();
for (const b of bars.values()) {
  let sum = 0;
  for (let i = 0; i < b.length; i++) {
    sum += b[i].c; if (i >= 1200) sum -= b[i - 1200].c;
    if (i < 1199) continue;
    const e = breadth.get(b[i].t) ?? { up: 0, n: 0 };
    e.n++; if (b[i].c > sum / 1200) e.up++;
    breadth.set(b[i].t, e);
  }
}
const above50 = (t: number) => { const e = breadth.get(t); return e && e.n >= 10 ? e.up / e.n : null; };
const GATES = [{ filtered: true, ok: (t: number) => (above50(t) ?? 0) >= 0.3 }, { filtered: false, ok: (t: number) => above50(t) !== null }];
const key = (filtered: boolean, name: string) => `${filtered ? 'filter' : 'none'}|${name}`;

// ---- worker: replay a share of the coins, print the trades as JSON -------------------------------------------------
type Out = { trades: Record<string, Trade[]>; missed: Record<string, Trade[]>; checked: number };
const shardArg = process.argv.find((a) => a.startsWith('--shard='));
if (shardArg) {
  const k = Number(shardArg.slice(8)), out: Out = { trades: Object.fromEntries(GATES.flatMap((g) => ENTRIES.map((e) => [key(g.filtered, e.name), []]))), missed: { true: [], false: [] }, checked: 0 };
  for (const asset of HISTORY_COINS.filter((_, i) => i % SHARDS === k)) {
    const b = bars.get(asset);
    if (!b) continue;
    for (const id of IDS) {
      const s = strategyById.get(id)!, params = liveParams(id), sigs: SignalCache = new Array(b.length).fill(null);
      for (let i = s.minBars; i < b.length; i++) sigs[i] = s.evaluate(b.slice(Math.max(0, i + 1 - WINDOW), i + 1), params);
      if (CHECK) for (const e of ENTRIES.filter((e) => e.below === 0 && e.chase === null && e.slipBps === SLIPPAGE_BPS)) {
        const cfg = { ...DEFAULT_BT, riskPct: 0.005, maxPositionPct: 0.5, orderStyle: e.ttl ? 'limit' as const : 'market' as const, limitTtlBars: e.ttl || 1 };
        const ref = backtest(b, s, params, cfg, 0, b.length, sigs).trades.filter((t) => t.reason !== 'end_of_data' && t.risk);
        const mine = run(id, asset, b, s.minBars, sigs, e, 0, () => true).trades;
        // the backtester's market style pays taker + slippage on a take-profit; here it rests as a limit whatever the entry
        const same = (t: (typeof ref)[number], m: Trade) => t.entryT === m.entryT && t.exitT === m.exitT && (Math.abs(t.pnl / t.risk! - m.r) < 1e-6 || (!e.ttl && m.why === 'target'));
        if (ref.length !== mine.length || ref.some((t, j) => !same(t, mine[j]))) { console.error(`CHECK FAILED ${id} ${asset} "${e.name}": backtester ${ref.length} trades, this script ${mine.length}`); process.exit(1); }
        out.checked += mine.length;
      }
      for (const g of GATES) for (const e of ENTRIES) {
        const r = run(id, asset, b, s.minBars, sigs, e, FUNDING_PER_H, g.ok);
        out.trades[key(g.filtered, e.name)].push(...r.trades);
        if (e === ENTRIES[0]) for (const at of r.missed) { const t = wouldHaveMade(id, asset, b, at, sigs[at]!); if (t) out.missed[String(g.filtered)].push(t); }
      }
    }
  }
  await Bun.write(Bun.stdout, JSON.stringify(out));
  process.exit(0);
}

// ---- parent: market breadth, then the shards -----------------------------------------------------------------------
for (const id of IDS) console.error(`${id}: params ${JSON.stringify(liveParams(id))}`);
const procs = Array.from({ length: SHARDS }, (_, k) => Bun.spawn(['nice', '-n', '15', process.execPath, import.meta.path, `--shard=${k}`, ...(CHECK ? ['--check'] : [])], { stdout: 'pipe', stderr: 'inherit' }));
const texts = procs.map((p) => new Response(p.stdout).text());
const codes = await Promise.all(procs.map((p) => p.exited));
if (codes.some((c) => c)) { console.error('a shard failed'); process.exit(1); }
const parts = (await Promise.all(texts)).map((t) => JSON.parse(t) as Out);
const tradesOf = (filtered: boolean, e: Entry) => parts.flatMap((p) => p.trades[key(filtered, e.name)]);
if (CHECK) console.error(`check passed: ${parts.reduce((s, p) => s + p.checked, 0)} trades match the backtester on every coin and strategy`);

// ---- scoring ---------------------------------------------------------------------------------------------------------
const avg = (xs: number[]) => (xs.length ? xs.reduce((s, x) => s + x, 0) / xs.length : 0);
const pct = (x: number) => `${x >= 0 ? '+' : ''}${(x * 100).toFixed(1)}%`;
const rr = (x: number) => `${x >= 0 ? '+' : ''}${x.toFixed(3)}R`;
const ref = tradesOf(false, ENTRIES[0]);
const from = Math.min(...ref.map((t) => t.entryT)), to = Math.max(...ref.map((t) => t.entryT)), mid = from + (to - from) / 2;
const day = (t: number) => new Date(t).toISOString().slice(0, 10);
const perCoin = (ts: Trade[]) => { const m = new Map<string, number>(); for (const t of ts) m.set(t.asset, (m.get(t.asset) ?? 0) + t.r); return m; };
console.log(`two strategies x ${coins} coins, ${day(from)} to ${day(to)} (split ${day(mid)})`);

const rows: any[] = [], missedRows: any[] = [];
for (const filtered of [true, false]) {
  console.log(`\n${filtered ? 'WITH the 30% market filter (live since Dec 16)' : 'WITHOUT the market filter'}`);
  console.log(['entry'.padEnd(27), 'trades', ' win%', '   avg R', ' total R', '1st half', '2nd half', 'breakout', 'momentum', '| account', 'tie range   ', 'max DD', '| coins better', 'passes'].join('  '));
  const base = tradesOf(filtered, ENTRIES[0]), baseCoin = perCoin(base);
  let today: any = null;
  for (const e of ENTRIES) {
    const ts = tradesOf(filtered, e), rs = (f: (t: Trade) => boolean) => avg(ts.filter(f).map((t) => t.r));
    const acc = account(ts), m = perCoin(ts), names = [...new Set([...baseCoin.keys(), ...m.keys()])];
    const better = names.filter((a) => (m.get(a) ?? 0) > (baseCoin.get(a) ?? 0) + 1e-9).length;
    const row: any = { filtered, entry: e.name, n: ts.length, win: ts.filter((t) => t.r > 0).length / ts.length, avgR: avg(ts.map((t) => t.r)), totalR: ts.reduce((s, t) => s + t.r, 0),
      h1: rs((t) => t.sigT < mid), h2: rs((t) => t.sigT >= mid), breakout: rs((t) => t.id === 'breakout_week'), momentum: rs((t) => t.id === 'momentum_24h'),
      account: { n: acc.n, ret: acc.ret, lo: acc.lo, hi: acc.hi, dd: acc.dd }, coinsBetter: better, coins: names.length };
    today ??= row;
    row.passes = e === ENTRIES[0] ? null : row.h1 > today.h1 && row.h2 > today.h2 && row.breakout > today.breakout && row.momentum > today.momentum && better >= 24 && row.account.dd <= today.account.dd + 0.02;
    rows.push(row);
    console.log([e.name.padEnd(27), String(row.n).padStart(6), `${(row.win * 100).toFixed(0)}%`.padStart(5), rr(row.avgR).padStart(8), row.totalR.toFixed(0).padStart(8), rr(row.h1).padStart(8), rr(row.h2).padStart(8), rr(row.breakout).padStart(8), rr(row.momentum).padStart(8),
      '|', pct(row.account.ret).padStart(7), `${pct(row.account.lo)} to ${pct(row.account.hi)}`.padStart(16), pct(-row.account.dd).padStart(6), '|', `${better}/${names.length}`.padStart(12), row.passes === null ? '' : row.passes ? 'YES' : 'no'].join('  '));
  }
  const ms = parts.flatMap((p) => p.missed[String(filtered)]), share = ms.length / (ms.length + base.length), rs = ms.map((t) => t.r);
  const se = Math.sqrt(avg(rs.map((r) => (r - avg(rs)) ** 2)) / rs.length), mkt = tradesOf(filtered, ENTRIES[4]), sum = (ts: Trade[]) => ts.reduce((s, t) => s + t.r, 0);
  const mr = { filtered, n: ms.length, share, avgR: avg(rs), se, extraTrades: mkt.length - base.length, extraR: sum(mkt) - sum(base) };
  missedRows.push(mr);
  // each missed signal is valued on its own here; most of those moves get bought a little later anyway, so the net matters
  console.log(`missed today: ${mr.n} signals (${(share * 100).toFixed(1)}%), worth ${rr(mr.avgR)} each at market (give or take ${se.toFixed(2)}). Buying everything at market instead adds only ${mr.extraTrades} trades and changes total R by ${mr.extraR >= 0 ? '+' : ''}${mr.extraR.toFixed(0)}`);
}
await Bun.write(join(import.meta.dir, '..', 'data', 'entry-test.json'), JSON.stringify({ ts: Date.now(), from, to, mid, coins, fundingPerH: FUNDING_PER_H, rows, missed: missedRows }, null, 1));
