// Should the live short strategy (failed_breakout_1h) only trade while the market is weak? Over two years it breaks about
// even, yet new longs already pause when fewer than 30% of coins are above their 50-day average, and a short ought to be
// the mirror image of that. This replays it on every coin with the live rules and splits its trades by the same
// market reading, taken at the signal bar:
//   - average R below and above each cutoff, in both halves of the history, by quarter and by coin
//   - a range for each average that resamples whole days (coins fall together, so trades on one day are not independent)
//   - what is left without the five best days, and after shorts pay funding (they do when perp funding is negative)
//   - the entry question from scripts/entry-test.ts, which only covers the two long strategies: does a longer-lasting
//     limit or a market order do better than today's one-bar limit?
// The split was noticed after looking at the results, so treat it as a lead with a natural cutoff (30%, the one the longs
// use), not as proof. The other cutoffs are shown to see whether 30% is a lucky pick.
//   bun scripts/short-filter-test.ts
import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Candle } from '../shared/types';
import { backtest, DEFAULT_BT, WINDOW, type SignalCache } from '../server/trading/backtest';
import { strategyById } from '../server/trading/strategies';
import { HISTORY_COINS, loadHistory } from '../server/trading/history';
import { EXEC, SLIPPAGE_BPS } from '../server/trading/exec-config';

const ID = 'failed_breakout_1h', H = 3_600_000, DAY = 24 * H, CUT = 0.3;
const s = strategyById.get(ID)!, slip = SLIPPAGE_BPS / 1e4;
const DB = join(import.meta.dir, '..', 'data', 'axon.db');
let params: Record<string, number> = s.defaults;
if (existsSync(DB)) {
  const db = new Database(DB, { readonly: true });
  const r = db.query('SELECT params FROM strategies WHERE id=?').get(ID) as { params: string } | null;
  db.close();
  if (r?.params) params = { ...s.defaults, ...JSON.parse(r.params) };
}

// ---- history, and the share of coins above their 50-day average at each bar's close -------------------------------
const bars = new Map<string, Candle[]>();
for (const a of HISTORY_COINS) { const b = loadHistory(a, '1h'); if (b.length > 1000) bars.set(a, b); }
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

// ---- trades --------------------------------------------------------------------------------------------------------
type T = { asset: string; t: number; r: number; above: number; hours: number; size: number }; // size: notional per $ at risk
const STYLES = [['limit, 1 bar (today)', 'limit', 1], ['limit, 2 bars', 'limit', 2], ['limit, 4 bars', 'limit', 4], ['market', 'market', 1]] as const;
const byStyle = new Map<string, T[]>(STYLES.map((x) => [x[0], []]));
for (const [asset, b] of bars) {
  const sigs: SignalCache = new Array(b.length).fill(null);
  for (let i = s.minBars; i < b.length; i++) sigs[i] = s.evaluate(b.slice(Math.max(0, i + 1 - WINDOW), i + 1), params);
  for (const [name, orderStyle, limitTtlBars] of STYLES) {
    for (const t of backtest(b, s, params, { ...DEFAULT_BT, riskPct: 0.005, maxPositionPct: 0.5, orderStyle, limitTtlBars }, 0, b.length, sigs).trades) {
      const above = above50(t.entryT - H);
      if (t.reason === 'end_of_data' || !t.risk || above === null) continue;
      let pnl = t.pnl;
      // the backtester's market style also buys back at market on a take-profit; AXON's take-profit rests as a limit
      if (orderStyle === 'market' && t.reason === 'target') { const tg = t.exit / (1 + slip); pnl += t.qty * (t.exit - tg) + t.qty * (t.exit * EXEC.takerFee - tg * EXEC.makerFee); }
      byStyle.get(name)!.push({ asset, t: t.entryT, r: pnl / t.risk, above, hours: (t.exitT - t.entryT) / H, size: (t.entry * t.qty) / t.risk });
    }
  }
}

// ---- report --------------------------------------------------------------------------------------------------------
const today = byStyle.get(STYLES[0][0])!;
const from = today.reduce((m, x) => Math.min(m, x.t), Infinity), to = today.reduce((m, x) => Math.max(m, x.t), 0), mid = (from + to) / 2;
const avg = (x: T[]) => (x.length ? x.reduce((q, y) => q + y.r, 0) / x.length : 0);
const f = (x: number) => `${x >= 0 ? '+' : ''}${x.toFixed(3)}R`;
const halves = (x: T[]) => `${f(avg(x.filter((y) => y.t < mid)))} / ${f(avg(x.filter((y) => y.t >= mid)))}`;
const group = <K>(x: T[], key: (y: T) => K) => { const m = new Map<K, T[]>(); for (const y of x) { const k = key(y); const g = m.get(k); if (g) g.push(y); else m.set(k, [y]); } return m; };
function range(x: T[], n = 2000) {
  const days = [...group(x, (y) => Math.floor(y.t / DAY)).values()].map((v) => [v.reduce((q, y) => q + y.r, 0), v.length]);
  let seed = 7; const rnd = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648; // fixed seed: same answer every run
  const means = Array.from({ length: n }, () => { let a = 0, c = 0; for (let j = 0; j < days.length; j++) { const d = days[Math.floor(rnd() * days.length)]; a += d[0]; c += d[1]; } return a / c; }).sort((p, q) => p - q);
  return `90% range ${f(means[Math.floor(n * 0.05)])} to ${f(means[Math.floor(n * 0.95)])}, below zero in ${((means.filter((v) => v < 0).length / n) * 100).toFixed(0)}%`;
}
const quarter = (y: T) => { const d = new Date(y.t); return `${d.getUTCFullYear()}Q${Math.floor(d.getUTCMonth() / 3) + 1}`; };
const day = (t: number) => new Date(t).toISOString().slice(0, 10);
console.log(`${ID} on ${bars.size} coins, ${day(from)} to ${day(to)} (split ${day(mid)}), params ${JSON.stringify(params)}`);
console.log(`\nentry style, all ${today.length} trades`);
for (const [name, x] of byStyle) console.log(name.padEnd(22), String(x.length).padStart(5), f(avg(x)), ' halves', halves(x));
console.log('\ncutoff: trades with fewer coins than this above their 50-day average, and the rest');
for (const c of [0.1, 0.2, 0.3, 0.4, 0.5]) {
  const w = today.filter((y) => y.above < c), h = today.filter((y) => y.above >= c);
  console.log(`${c * 100}%`.padEnd(5), 'weak', String(w.length).padStart(4), f(avg(w)), 'halves', halves(w), '| healthy', String(h.length).padStart(4), f(avg(h)), 'halves', halves(h));
}
for (const [name, x] of [['weak market (under 30%)', today.filter((y) => y.above < CUT)], ['healthy market (30%+)', today.filter((y) => y.above >= CUT)]] as const) {
  const days = [...group(x, (y) => Math.floor(y.t / DAY))].sort((a, b) => b[1].reduce((q, y) => q + y.r, 0) - a[1].reduce((q, y) => q + y.r, 0));
  const best = new Set(days.slice(0, 5).map((d) => d[0])), coins = [...group(x, (y) => y.asset).values()];
  console.log(`\n${name}: ${x.length} trades, ${f(avg(x))}, ${range(x)}`);
  console.log(`  coins that made money: ${coins.filter((v) => avg(v) > 0).length}/${coins.length}; without the five best days: ${f(avg(x.filter((y) => !best.has(Math.floor(y.t / DAY)))))}`);
  console.log(`  after shorts pay funding of 10/20/40% a year: ${[0.1, 0.2, 0.4].map((yr) => f(avg(x.map((y) => ({ ...y, r: y.r - (y.size * yr * y.hours) / 8760 }))))).join(' / ')}`);
  console.log(`  by quarter: ${[...group(x, quarter)].sort((a, b) => a[0].localeCompare(b[0])).map(([q, v]) => `${q} ${f(avg(v))} (${v.length})`).join('  ')}`);
}
