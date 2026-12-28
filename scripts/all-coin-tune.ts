// Would tuning a strategy on every coin at once find settings that hold up? Asked on Dec 28 2026, after auto-apply had
// re-tuned nine idle strategies 31 to 36 times each from one coin's walk-forward at a time.
//
// Marks, written before the first run:
//   - each strategy's whole settings grid is replayed on all coins over data/history.db at live costs;
//   - the setting is CHOSEN on the first half of the span (best average R with at least 60 trades there);
//   - it passes only if, in the second half, it earns at least +0.03R a trade over at least 60 trades, and the full
//     check (deep-evidence.ts: both halves, random entries, profit factor, coins up) then calls it robust.
//   - the same is done on the trades the market pause allows ("paused"), which are the ones the bot would take.
// With 18 strategies and two readings, about one or two lucky passes of the second half alone would be no surprise.
// Result: no setting of 15 of the 18 makes money in both halves on all trades; only the three strategies the bot has
// traded pass (failed_breakout_1h on the paused reading only). Takes about 2.5 minutes on 6 lanes.
//   bun scripts/all-coin-tune.ts                 every 15m and 1h strategy (5m ones lose to fees whatever the setting)
//   bun scripts/all-coin-tune.ts --worker a      internal: one strategy, prints one JSON line
import { STRATEGIES, strategyById, IndCtx } from '../server/trading/strategies';
import { backtest, grid, DEFAULT_BT, WINDOW, type BtConfig, type SignalCache } from '../server/trading/backtest';
import { breadthHistory, deepEvaluate, gateSignals, stats, type Stats } from '../server/trading/deep-evidence';
import { HISTORY_COINS, loadHistory } from '../server/trading/history';
import { tfMs } from '../shared/timeframes';

const MARKS = { minTrades: 60, minAvgR: 0.03 };
type Reading = 'all' | 'paused';
interface Combo { params: Record<string, number>; all: [Stats, Stats]; paused: [Stats, Stats] }

const at = process.argv.indexOf('--worker');
if (at >= 0) {
  const s = strategyById.get(process.argv[at + 1]);
  if (!s) { console.error('unknown strategy'); process.exit(2); }
  const cfg: BtConfig = { ...DEFAULT_BT, riskPct: 0.005, maxPositionPct: 0.5 };
  const combos = [...grid(s.grid, s.defaults)];
  const hourly = HISTORY_COINS.map((a) => loadHistory(a, '1h'));
  const breadth = breadthHistory(hourly), barMs = tfMs(s.tf);
  const sets = HISTORY_COINS.map((a, i) => (s.tf === '1h' ? hourly[i] : loadHistory(a, s.tf))).filter((b) => b.length > s.minBars + 500);
  const from = Math.min(...sets.map((b) => b[0].t)), to = Math.max(...sets.map((b) => b.at(-1)!.t)), mid = from + (to - from) / 2;
  const rs = combos.map(() => ({ all: [[], []] as [number[], number[]], paused: [[], []] as [number[], number[]] }));
  for (const bars of sets) {
    const sigs: SignalCache[] = combos.map(() => new Array(bars.length).fill(null));
    for (let i = s.minBars; i < bars.length; i++) {
      const w = bars.slice(Math.max(0, i + 1 - WINDOW), i + 1), ctx = new IndCtx(w);
      for (let c = 0; c < combos.length; c++) sigs[c][i] = s.evaluate(w, combos[c], ctx);
    }
    for (let c = 0; c < combos.length; c++) {
      for (const [k, cache] of [['all', sigs[c]], ['paused', gateSignals(bars, sigs[c], barMs, breadth)]] as [Reading, SignalCache][]) {
        for (const t of backtest(bars, s, combos[c], cfg, 0, bars.length, cache).trades)
          if (t.reason !== 'end_of_data') rs[c][k][t.entryT < mid ? 0 : 1].push(t.risk && t.risk > 0 ? t.pnl / t.risk : 0);
      }
    }
  }
  const out: Combo[] = combos.map((params, c) => ({ params, all: [stats(rs[c].all[0]), stats(rs[c].all[1])], paused: [stats(rs[c].paused[0]), stats(rs[c].paused[1])] }));
  const picks: Record<string, unknown> = {};
  for (const k of ['all', 'paused'] as Reading[]) {
    const best = out.filter((o) => o[k][0].n >= MARKS.minTrades).sort((a, b) => b[k][0].avgR - a[k][0].avgR)[0];
    if (!best) { picks[k] = null; continue; }
    const holds = best[k][1].n >= MARKS.minTrades && best[k][1].avgR >= MARKS.minAvgR;
    const deep = holds ? deepEvaluate(s, best.params) : null; // the slow full check, only for a setting that held up
    picks[k] = { params: best.params, first: best[k][0], second: best[k][1], holds, verdict: deep ? (k === 'all' ? deep : deep.gated!).verdict : null, reason: deep ? (k === 'all' ? deep : deep.gated!).reason : null };
  }
  const both = (k: Reading) => out.filter((o) => o[k][0].avgR > 0 && o[k][1].avgR > 0).length;
  console.log(JSON.stringify({ id: s.id, combos: combos.length, picks, bothUp: { all: both('all'), paused: both('paused') } }));
  process.exit(0);
}

const t0 = Date.now();
const queue = STRATEGIES.filter((s) => s.tf !== '5m').sort((a, b) => Number(b.tf === '15m') - Number(a.tf === '15m')).map((s) => s.id);
const f = (x: number) => `${x >= 0 ? '+' : ''}${x.toFixed(3)}`;
const lanes = Number(process.env.AXON_DEEP_LANES ?? 6);
await Promise.all(Array.from({ length: lanes }, async () => {
  while (queue.length) {
    const id = queue.shift()!;
    const p = Bun.spawn(['nice', '-n', '15', process.execPath, import.meta.path, '--worker', id], { stdout: 'pipe', stderr: 'inherit' });
    const text = await new Response(p.stdout).text();
    if ((await p.exited) !== 0) { console.log(`${id} FAILED`); process.exitCode = 1; continue; }
    const r = JSON.parse(text.trim().split('\n').at(-1)!);
    for (const k of ['all', 'paused']) {
      const x = r.picks[k];
      console.log(`${id.padEnd(28)} ${k.padEnd(6)} ${x ? `first ${f(x.first.avgR)}R (${x.first.n}) -> second ${f(x.second.avgR)}R (${x.second.n})  ${x.holds ? `held up; ${x.verdict}: ${x.reason}` : 'fails'}  ${JSON.stringify(x.params)}` : 'too few trades'}  | up in both halves: ${r.bothUp[k]}/${r.combos}`);
    }
  }
}));
console.log(`done in ${Math.round((Date.now() - t0) / 1000)}s`);
