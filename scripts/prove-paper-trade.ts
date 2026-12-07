// Proof run: one complete paper trade on the LIVE Coinbase BTC-USD feed, in an isolated database.
//
//   bun run scripts/prove-paper-trade.ts            market entry (walks the live asks), 20 s time stop
//   bun run scripts/prove-paper-trade.ts --limit    post-only limit entry resting at the live best bid, filled only
//                                                   by real trades (queue model), resting take-profit, 60 s time stop
//   optional: --db <path>  (default data/proof/paper-proof.db)
//
// What is real: the Coinbase L2 book, its trades and their freshness, the risk gate, the fills, position monitoring
// on every book update, the exit fill against the live bids, fees, and the ledger. What is NOT the normal path: the
// entry intent is created here instead of by a strategy signal + orchestrator score, so this proves the execution
// loop, not a strategy. The exit is a time stop so the run finishes quickly; stop and target exits are covered by
// tests/paper-lifecycle.test.ts and tests/paper-limit.test.ts. A limit entry may legitimately never fill (the market
// moves away); the run then reports that and exits with code 3.
// It never touches data/axon.db and never sends anything to an exchange.
import { existsSync, rmSync } from 'node:fs';
import { openDb, getDb } from '../server/core/db';
import { paper, PAPER_CONFIG } from '../server/trading/paper';
import { hub } from '../server/market/hub';
import { startCoinbase } from '../server/adapters/coinbase';

const args = process.argv.slice(2);
const LIMIT = args.includes('--limit');
const DB = args.includes('--db') ? args[args.indexOf('--db') + 1] : 'data/proof/paper-proof.db';
if (DB.endsWith('axon.db')) throw new Error('refusing to run against the main database');
for (const f of [DB, `${DB}-wal`, `${DB}-shm`]) if (existsSync(f)) rmSync(f);
openDb(DB);
paper.init();

const ID = 'coinbase:BTC-USD';
const say = (s: string) => console.log(`${new Date().toISOString().slice(11, 23)}  ${s}`);
const f2 = (x: number) => x.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const HOLD_MS = LIMIT ? 60_000 : 20_000;

startCoinbase();
say(`connecting to Coinbase Exchange WebSocket… (${LIMIT ? 'LIMIT' : 'MARKET'} entry)`);
const t0 = Date.now();
while (!(hub.books.get(ID)?.valid && hub.venueHealthy('coinbase'))) {
  if (Date.now() - t0 > 30_000) { say('FAILED: no valid live BTC-USD book within 30 s'); process.exit(1); }
  await Bun.sleep(200);
}
let lastMonitor = 0, prints = 0;
hub.bus.on('book', (b: any) => { if (b.instrumentId === ID && Date.now() - lastMonitor > 250 && paper.hasActivity()) { lastMonitor = Date.now(); paper.monitor(); } });
hub.bus.on('trade', (t: any) => { if (t.instrumentId === ID) prints++; paper.onTrade(t); });

const book = hub.books.get(ID)!;
const ask = book.asks[0].p, bid = book.bids[0].p;
say(`live book: bid ${f2(bid)} (${book.bids[0].s} BTC) / ask ${f2(ask)}, ${book.bids.length}+${book.asks.length} levels, age ${Date.now() - book.ts} ms`);

// Stop 1% below, target 2% above: wide enough that the round-trip fees pass the cost-vs-target check.
const ref = LIMIT ? bid : ask;
const { orderId, decision } = await paper.submitEntry({
  intent: { clientOrderId: `proof-${Date.now()}`, instrumentId: ID, asset: 'BTC', side: 'buy', purpose: 'entry', refPrice: ref,
    ...(LIMIT ? { orderType: 'limit' as const, limitPrice: bid } : { orderType: 'market' as const }),
    stop: +(ref * 0.99).toFixed(2), target: +(ref * 1.02).toFixed(2), strategyId: 'proof-run@manual', createdAt: Date.now(), mode: 'paper' },
  agent: 'proof-script', confidence: 0, rationale: 'execution-loop proof run (not a strategy signal)', evidence: [], invalidation: '1% stop',
  timeStopAt: Date.now() + HOLD_MS, strategyApproved: true, correlations: {},
});

say(`risk gate: ${decision.approved ? 'APPROVED' : 'REJECTED'} (${decision.checks.filter((c) => c.pass).length}/${decision.checks.length} checks pass)`);
for (const c of decision.checks) console.log(`              ${c.pass ? 'pass' : 'FAIL'}  ${c.name.padEnd(20)} ${c.detail}`);
if (!decision.approved) { say('no trade: the gate refused it, which is the correct outcome for those inputs'); process.exit(2); }

if (LIMIT) {
  const w = paper.working.get(orderId)!;
  say(`ENTRY resting: post-only buy ${w.qty.toFixed(8)} BTC @ ${f2(w.price)}, queue ahead ${w.queueAhead ?? 'unknown'} BTC, expires in ${Math.round(paper.policy.limitEntryTtlMs / 1000)} s; waiting for real prints…`);
  let lastQ = w.queueAhead;
  while (paper.working.has(orderId) && !getDb().query('SELECT 1 FROM positions WHERE entry_order_id=?').get(orderId)) {
    if (w.queueAhead !== lastQ) { say(`  queue ahead ${w.queueAhead} BTC (sell prints at ${f2(w.price)} consumed it; cancellations are not credited)`); lastQ = w.queueAhead; }
    await Bun.sleep(100);
  }
  // wait for the full fill or expiry, then report
  while (paper.working.has(orderId)) await Bun.sleep(100);
}

const o = paper.order(orderId) as any;
const pos = getDb().query('SELECT * FROM positions WHERE entry_order_id=?').get(orderId) as any;
if (!pos) {
  if (LIMIT) { say(`NO FILL: the limit entry ${o.status} (${prints} BTC-USD prints seen; the market did not trade through ${f2(o.limit_price)} with our place in the queue). No trade, nothing forced.`); process.exit(3); }
  say(`FAILED: entry ended as ${o.status} (${o.reject_reason ?? ''})`); process.exit(1);
}
const entryFills = getDb().query('SELECT ts, price, qty, fee, liquidity FROM fills WHERE order_id=? ORDER BY ts').all(orderId) as any[];
say(`ENTRY ${o.status}: bought ${o.filled_qty.toFixed(8)} BTC @ ${f2(o.avg_price)} (notional $${f2(o.avg_price * o.filled_qty)}) in ${entryFills.length} fill(s), ${entryFills.map((f) => f.liquidity).join('/')}, fee $${f2(o.fees)}${LIMIT ? '' : `, slippage vs ref ${o.slippage_bps.toFixed(2)} bps, signal→fill ${o.latency_ms} ms`}`);
if (LIMIT) {
  const tgt = [...paper.working.values()].find((w) => w.kind === 'target' && w.positionId === pos.id);
  say(`take-profit resting: limit sell ${tgt ? `${tgt.qty.toFixed(8)} BTC @ ${f2(tgt.price)}` : 'NOT PLACED'}; stop ${f2(pos.stop)} (market); time stop at +${HOLD_MS / 1000} s from entry signal`);
} else say(`position open: stop ${f2(pos.stop)}, target ${f2(pos.take_profit)}, time stop in ${HOLD_MS / 1000} s; monitoring every live book update…`);

const deadline = Date.now() + HOLD_MS + 60_000;
let closed: any = null;
while (Date.now() < deadline) {
  closed = getDb().query("SELECT * FROM positions WHERE id=? AND status='closed'").get(pos.id);
  if (closed) break;
  await Bun.sleep(250);
}
if (!closed) { say('FAILED: position did not close in time'); process.exit(1); }

const exitOrder = paper.order(closed.exit_order_id) as any;
say(`EXIT ${exitOrder.status} (${closed.exit_reason}): sold ${exitOrder.filled_qty.toFixed(8)} BTC @ ${f2(closed.exit_price)} (${exitOrder.type}), fee $${f2(exitOrder.fees)}`);
say(`realized P&L $${f2(closed.realized_pnl)} (price move $${f2((closed.exit_price - o.avg_price) * o.filled_qty)}, total fees $${f2(closed.fees)}), MFE ${(closed.mfe * 1e4).toFixed(1)} bps, MAE ${(closed.mae * 1e4).toFixed(1)} bps`);

const recon = Math.abs(paper.cash - (PAPER_CONFIG.startingCash + paper.realized));
say(`ledger: cash $${f2(paper.cash)} = start $${f2(PAPER_CONFIG.startingCash)} + realized $${f2(paper.realized)} → ${recon < 1e-6 ? 'RECONCILED' : `MISMATCH ${recon}`}`);
const timeline = getDb().query(`SELECT e.order_id, e.ts, e.to_status, e.detail, o.intent, o.type FROM order_events e JOIN orders o ON o.id=e.order_id
  WHERE o.position_id=? OR o.id=? ORDER BY e.ts, e.rowid`).all(pos.id, orderId) as any[];
console.log('\n  order timeline');
for (const e of timeline) console.log(`    ${new Date(e.ts).toISOString().slice(11, 23)}  ${(e.intent === 'entry' ? 'entry' : e.type === 'limit' ? 'tp' : 'exit').padEnd(5)}  ${e.to_status.padEnd(10)} ${e.detail ?? ''}`);
console.log(`\n  database: ${DB} (isolated; the main data/axon.db was not touched)`);
process.exit(recon < 1e-6 ? 0 : 1);
