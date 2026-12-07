// Walk-forward every strategy on real Coinbase 5m history twice: market entries vs limit entries.
//   bun run scripts/compare-entry-styles.ts [days=14]
// Uses an isolated database for the candle cache (data/proof/research.db); never touches data/axon.db.
// Same code path as A08 (walkForward), run in-process instead of the sandbox worker.
import { openDb } from '../server/core/db';
import { historyForResearch } from '../server/market/candles';
import { primaryId } from '../server/core/registry';
import { STRATEGIES } from '../server/trading/strategies';
import { walkForward, DEFAULT_BT } from '../server/trading/backtest';

const days = Number(process.argv[2] ?? 14);
openDb('data/proof/research.db');
const f = (x: number, d = 2) => (Number.isFinite(x) ? x.toFixed(d) : '—');
const rows: string[][] = [['strategy', 'asset', 'entry', 'OOS trades', 'missed', 'fill', 'win', 'PF', 'exp $/trade', 'fees $/trade', 'net OOS $']];
for (const asset of ['BTC', 'ETH', 'SOL']) {
  for (const s of STRATEGIES) {
    const bars = await historyForResearch(primaryId(asset), s.tf, days);
    for (const orderStyle of ['market', 'limit'] as const) {
      const wf = walkForward(bars, s, 4, { ...DEFAULT_BT, orderStyle });
      const o = wf.oos;
      // fees per OOS trade, from the fold backtests' own trades is not exposed; derive from folds' metrics
      const fees = wf.folds.reduce((a: number, x: any) => a + x.outOfSample.fees, 0), tr = wf.folds.reduce((a: number, x: any) => a + x.outOfSample.trades, 0);
      rows.push([s.id, asset, orderStyle, String(o.trades), orderStyle === 'limit' ? String(o.missedEntries) : '—', orderStyle === 'limit' ? `${f(o.fillRate * 100, 0)}%` : '—',
        `${f(o.winRate * 100, 0)}%`, f(o.profitFactor), f(o.expectancy), tr ? f(fees / tr) : '—', f(o.expectancy * o.trades, 0)]);
    }
    console.error(`done ${s.id} ${asset} (${bars.length} bars)`);
  }
}
const w = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
for (const r of rows) console.log(r.map((c, i) => (i < 3 ? c.padEnd(w[i]) : c.padStart(w[i]))).join('  '));
console.log(`\n${days}d of Coinbase 5m bars, 4-fold anchored walk-forward, parameter grid re-chosen per fold under each entry style.`);
console.log(`Fees: taker ${DEFAULT_BT.feeRate}, maker ${DEFAULT_BT.makerFeeRate} (assumptions). $100k equity, 0.5% risk per trade.`);
process.exit(0);
