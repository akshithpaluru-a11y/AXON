// Proof run: one complete paper trade on the LIVE Coinbase BTC-USD feed, in an isolated database.
//
//   bun run scripts/prove-paper-trade.ts [db-path]
//
// What is real: the Coinbase L2 book and its freshness, the risk gate, the fill (walks the live asks after the
// simulated 250 ms latency), position monitoring on every book update, the exit fill against the live bids,
// fees, and the ledger. What is NOT the normal path: the entry intent is created here instead of by a strategy
// signal + orchestrator score, so this proves the execution loop, not a strategy. The exit is a 20 s time stop so
// the run finishes quickly; stop and target exits are covered by tests/paper-lifecycle.test.ts.
// It never touches data/axon.db and never sends anything to an exchange.
import { existsSync, rmSync } from 'node:fs';
import { openDb, getDb } from '../server/core/db';
import { paper, PAPER_CONFIG } from '../server/trading/paper';
import { hub } from '../server/market/hub';
import { startCoinbase } from '../server/adapters/coinbase';

const DB = process.argv[2] ?? 'data/proof/paper-proof.db';
if (DB.endsWith('axon.db')) throw new Error('refusing to run against the main database');
for (const f of [DB, `${DB}-wal`, `${DB}-shm`]) if (existsSync(f)) rmSync(f);
openDb(DB);
paper.init();

const ID = 'coinbase:BTC-USD';
const say = (s: string) => console.log(`${new Date().toISOString().slice(11, 23)}  ${s}`);
const f2 = (x: number) => x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });

startCoinbase();
say('connecting to Coinbase Exchange WebSocket…');
const t0 = Date.now();
while (!(hub.books.get(ID)?.valid && hub.venueHealthy('coinbase'))) {
  if (Date.now() - t0 > 30_000) { say('FAILED: no valid live BTC-USD book within 30 s'); process.exit(1); }
  await Bun.sleep(200);
}
let lastMonitor = 0;
hub.bus.on('book', (b: any) => { if (b.instrumentId === ID && Date.now() - lastMonitor > 250 && paper.positions.size) { lastMonitor = Date.now(); paper.monitor(); } });

const book = hub.books.get(ID)!;
const ask = book.asks[0].p, bid = book.bids[0].p;
say(`live book: bid ${f2(bid)} / ask ${f2(ask)}, ${book.bids.length}+${book.asks.length} levels, age ${Date.now() - book.ts} ms`);

// Stop 1% below, target 2% above: wide enough that round-trip taker fees (2 × 0.25%) pass the cost check.
const { orderId, decision } = await paper.submitEntry({
  intent: { clientOrderId: `proof-${Date.now()}`, instrumentId: ID, asset: 'BTC', side: 'buy', purpose: 'entry', refPrice: ask,
    stop: +(ask * 0.99).toFixed(2), target: +(ask * 1.02).toFixed(2), strategyId: 'proof-run@manual', createdAt: Date.now(), mode: 'paper' },
  agent: 'proof-script', confidence: 0, rationale: 'execution-loop proof run (not a strategy signal)', evidence: [], invalidation: '1% stop',
  timeStopAt: Date.now() + 20_000, strategyApproved: true, correlations: {},
});

say(`risk gate: ${decision.approved ? 'APPROVED' : 'REJECTED'} (${decision.checks.filter((c) => c.pass).length}/${decision.checks.length} checks pass)`);
for (const c of decision.checks) console.log(`              ${c.pass ? 'pass' : 'FAIL'}  ${c.name.padEnd(20)} ${c.detail}`);
if (!decision.approved) { say('no trade: the gate refused it, which is the correct outcome for those inputs'); process.exit(2); }

const o = paper.order(orderId) as any;
const pos = getDb().query('SELECT * FROM positions WHERE entry_order_id=?').get(orderId) as any;
if (!pos) { say(`FAILED: entry ended as ${o.status} (${o.reject_reason ?? ''})`); process.exit(1); }
say(`ENTRY ${o.status}: bought ${o.filled_qty.toFixed(8)} BTC @ ${f2(o.avg_price)} (notional $${f2(o.avg_price * o.filled_qty)}), fee $${f2(o.fees)}, slippage vs ref ${o.slippage_bps.toFixed(2)} bps, signal→fill ${o.latency_ms} ms`);
say(`position open: stop ${f2(pos.stop)}, target ${f2(pos.take_profit)}, time stop in 20 s; monitoring every live book update…`);

const deadline = Date.now() + 60_000;
let closed: any = null;
while (Date.now() < deadline) {
  closed = getDb().query("SELECT * FROM positions WHERE id=? AND status='closed'").get(pos.id);
  if (closed) break;
  await Bun.sleep(250);
}
if (!closed) { say('FAILED: position did not close within 60 s'); process.exit(1); }

const exitOrder = paper.order(closed.exit_order_id) as any;
say(`EXIT ${exitOrder.status} (${closed.exit_reason}): sold ${exitOrder.filled_qty.toFixed(8)} BTC @ ${f2(closed.exit_price)}, fee $${f2(exitOrder.fees)}`);
say(`realized P&L $${f2(closed.realized_pnl)} (price move $${f2((closed.exit_price - o.avg_price) * o.filled_qty)}, total fees $${f2(closed.fees)}), MFE ${(closed.mfe * 1e4).toFixed(1)} bps, MAE ${(closed.mae * 1e4).toFixed(1)} bps`);

const recon = Math.abs(paper.cash - (PAPER_CONFIG.startingCash + paper.realized));
say(`ledger: cash $${f2(paper.cash)} = start $${f2(PAPER_CONFIG.startingCash)} + realized $${f2(paper.realized)} → ${recon < 1e-6 ? 'RECONCILED' : `MISMATCH ${recon}`}`);
const timeline = getDb().query('SELECT e.order_id, e.ts, e.to_status, e.detail FROM order_events e JOIN orders o ON o.id=e.order_id WHERE o.position_id=? ORDER BY e.ts, e.rowid').all(pos.id) as any[];
console.log('\n  order timeline');
for (const e of timeline) console.log(`    ${new Date(e.ts).toISOString().slice(11, 23)}  ${e.order_id === orderId ? 'entry' : 'exit '}  ${e.to_status.padEnd(10)} ${e.detail ?? ''}`);
console.log(`\n  database: ${DB} (isolated; the main data/axon.db was not touched)`);
process.exit(recon < 1e-6 ? 0 : 1);
