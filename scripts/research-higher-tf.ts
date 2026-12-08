// Walk-forward the 15m and 1h strategy variants on real Coinbase history, under both entry styles.
//   bun run scripts/research-higher-tf.ts
// Uses an isolated database for the candle cache (data/proof/research.db); never touches data/axon.db.
// Same code path as A08 (walkForward), run in-process instead of the sandbox worker. Writes data/proof/higher-tf.json.
//
// Promotion rule, fixed before looking at results: a variant goes to PAPER only if, pooled across all assets,
//   limit entries (the live style): >= 30 out-of-sample trades, profit factor >= 1.15, positive expectancy, AND
//   market entries (taker in, the conservative case): positive expectancy.
// Everything else stays in RESEARCH, where A08 keeps re-testing it every cycle.
import { openDb } from '../server/core/db';
import { historyForResearch } from '../server/market/candles';
import { primaryId } from '../server/core/registry';
import { HIGHER_TF } from '../server/trading/strategies';
import { walkForward, DEFAULT_BT, backtest } from '../server/trading/backtest';
import { tradeStats } from '../shared/stats';
import { writeFileSync } from 'node:fs';

const ASSETS = ['BTC', 'ETH', 'SOL', 'XRP', 'DOGE', 'ADA', 'AVAX', 'LINK'];
const DAYS: Record<string, number> = { '15m': 30, '1h': 120 };
openDb('data/proof/research.db');
const f = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : '—');

type Pooled = { pnl: number[]; missed: number };
const out: any = { ranAt: new Date().toISOString(), assets: ASSETS, days: DAYS, config: DEFAULT_BT, rule: 'limit: >=30 OOS trades, PF>=1.15, exp>0; market: exp>0', strategies: {} };
const summary: string[][] = [['strategy', 'tf', 'limit trades', 'fill', 'win', 'PF', 'exp $', 'market trades', 'market PF', 'market exp $', 'verdict']];
for (const s of HIGHER_TF) {
  const pooled: Record<'limit' | 'market', Pooled> = { limit: { pnl: [], missed: 0 }, market: { pnl: [], missed: 0 } };
  const perAsset: any[] = [];
  for (const asset of ASSETS) {
    let bars;
    try { bars = await historyForResearch(primaryId(asset), s.tf, DAYS[s.tf]); } catch (e) { console.error(`skip ${asset} ${s.tf}: ${(e as Error).message}`); continue; }
    if (bars.length < 600) { console.error(`skip ${asset} ${s.tf}: only ${bars.length} bars`); continue; }
    for (const orderStyle of ['limit', 'market'] as const) {
      const cfg = { ...DEFAULT_BT, orderStyle };
      const wf = walkForward(bars, s, 4, cfg);
      // re-run each fold's chosen params out of sample to collect the trades themselves (walkForward pools only stats)
      const n = bars.length, testLen = Math.floor(n / 5);
      for (const [k, fold] of wf.folds.entries()) {
        const trainEnd = testLen * (k + 1), testEnd = k === 3 ? n : trainEnd + testLen;
        const r = backtest(bars, s, fold.params, cfg, Math.max(0, trainEnd - 300), testEnd);
        pooled[orderStyle].pnl.push(...r.trades.filter((t) => t.entryT >= bars[trainEnd].t).map((t) => t.pnl));
      }
      pooled[orderStyle].missed += wf.oos.missedEntries ?? 0;
      perAsset.push({ asset, orderStyle, bars: bars.length, oos: { trades: wf.oos.trades, winRate: wf.oos.winRate, profitFactor: wf.oos.profitFactor, expectancy: wf.oos.expectancy, missed: wf.oos.missedEntries } });
    }
    console.error(`done ${s.id} ${asset} (${bars.length} bars)`);
  }
  const L = tradeStats(pooled.limit.pnl), M = tradeStats(pooled.market.pnl);
  const pass = L.trades >= 30 && L.profitFactor >= 1.15 && L.expectancy > 0 && M.expectancy > 0;
  out.strategies[s.id] = { tf: s.tf, limit: { ...L, missed: pooled.limit.missed }, market: M, perAsset, verdict: pass ? 'paper' : 'research' };
  summary.push([s.id, s.tf, String(L.trades), `${f((L.trades / (L.trades + pooled.limit.missed)) * 100, 0)}%`, `${f(L.winRate * 100, 0)}%`, f(L.profitFactor), f(L.expectancy),
    String(M.trades), f(M.profitFactor), f(M.expectancy), pass ? 'PAPER' : 'research']);
}
writeFileSync('data/proof/higher-tf.json', JSON.stringify(out, null, 2));
const w = summary[0].map((_, i) => Math.max(...summary.map((r) => r[i].length)));
for (const r of summary) console.log(r.map((c, i) => (i < 2 ? c.padEnd(w[i]) : c.padStart(w[i]))).join('  '));
console.log(`\nPooled out-of-sample trades across ${ASSETS.join(' ')}; 15m = ${DAYS['15m']}d, 1h = ${DAYS['1h']}d of Coinbase bars; 4-fold anchored walk-forward.`);
console.log(`$ figures at the backtest's 0.5% risk per trade on $100k. Fees: taker ${DEFAULT_BT.feeRate}, maker ${DEFAULT_BT.makerFeeRate} (assumptions).`);
process.exit(0);
