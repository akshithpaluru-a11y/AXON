// Full paper-trade lifecycle against a controlled L2 book: risk gate -> entry fill -> position -> exit -> accounting.
// The book here is a fixture so outcomes are deterministic; scripts/prove-paper-trade.ts runs the same path on the
// live Coinbase feed.
import { beforeAll, describe, expect, test } from 'bun:test';
import { openDb, getDb } from '../server/core/db';
import { paper, PAPER_CONFIG, type EntryRequest } from '../server/trading/paper';
import { hub } from '../server/market/hub';
import { health } from '../server/market/health';

const FEE = PAPER_CONFIG.takerFee;
const START = PAPER_CONFIG.startingCash;

/** A fresh, valid book: `levels` price levels each side, `size` units per level, 1 cent apart. */
function setBook(id: string, bid: number, ask: number, size = 100, levels = 20, ts = Date.now()) {
  hub.onBook({
    instrumentId: id, valid: true, ts,
    bids: Array.from({ length: levels }, (_, i) => ({ p: +(bid - i * 0.01).toFixed(2), s: size })),
    asks: Array.from({ length: levels }, (_, i) => ({ p: +(ask + i * 0.01).toFixed(2), s: size })),
  });
}
let n = 0;
const req = (id: string, o: Partial<EntryRequest> = {}): EntryRequest => ({
  intent: { clientOrderId: `ax-life-${++n}`, instrumentId: id, asset: id.split(':')[1].split('-')[0], side: 'buy', purpose: 'entry', refPrice: 100, stop: 98, target: 106, strategyId: 'trend_pullback@1.0.0', createdAt: Date.now(), mode: 'paper' },
  agent: 'test', confidence: 0.6, rationale: 'lifecycle test', evidence: [], invalidation: 'stop', timeStopAt: Date.now() + 3600_000, strategyApproved: true, correlations: {}, ...o,
});
const posOf = (orderId: string) => getDb().query('SELECT * FROM positions WHERE entry_order_id=?').get(orderId) as any;
const events = (orderId: string) => (getDb().query('SELECT to_status FROM order_events WHERE order_id=? ORDER BY rowid').all(orderId) as any[]).map((e) => e.to_status);
/** Drive the position monitor until the position closes (exits are async: 250 ms simulated latency each). */
async function untilClosed(orderId: string, tries = 8) {
  for (let i = 0; i < tries; i++) {
    paper.monitor();
    await Bun.sleep(PAPER_CONFIG.latencyMs + 80);
    if (posOf(orderId).status === 'closed') return posOf(orderId);
  }
  return posOf(orderId);
}

beforeAll(() => {
  openDb(':memory:');
  paper.init();
  const h = health('coinbase'); h.up(); h.message();
  setInterval(() => h.message(), 200); // keep the reference venue live for the duration of the suite
});

describe('paper trade lifecycle', () => {
  test('entry: approved by the gate, filled by walking the book, position opened, cash debited', async () => {
    const id = 'coinbase:LIFEA-USD';
    setBook(id, 99.99, 100.01);
    const { orderId, decision } = await paper.submitEntry(req(id));
    expect(decision.approved).toBe(true);
    expect(events(orderId)).toEqual(['new', 'approved', 'submitted', 'filled']);
    const o = paper.order(orderId) as any;
    // qty 150 (capped at 15% of equity); 100 @ 100.01 + 50 @ 100.02
    expect(o.filled_qty).toBeCloseTo(150, 9);
    expect(o.avg_price).toBeCloseTo((100 * 100.01 + 50 * 100.02) / 150, 9);
    expect(o.fees).toBeCloseTo(o.avg_price * 150 * FEE, 9);
    const p = posOf(orderId);
    expect(p.status).toBe('open');
    expect(paper.cash).toBeCloseTo(START - o.avg_price * 150 - o.fees, 6);
  });

  test('target exit: sells into the bid, closes the position, books realized P&L net of both fees', async () => {
    const id = 'coinbase:LIFEA-USD';
    const entry = getDb().query("SELECT * FROM orders WHERE instrument=? AND intent='entry'").get(id) as any;
    setBook(id, 106.5, 106.52);
    const p = await untilClosed(entry.id);
    expect(p.status).toBe('closed');
    expect(p.exit_reason).toBe('target');
    expect(p.exit_price).toBeCloseTo((100 * 106.5 + 50 * 106.49) / 150, 9);
    const exitFee = p.exit_price * 150 * FEE;
    expect(p.realized_pnl).toBeCloseTo((p.exit_price - entry.avg_price) * 150 - exitFee - entry.fees, 6);
    expect(p.realized_pnl).toBeGreaterThan(0);
    expect(paper.positions.size).toBe(0);
    expect(paper.cash).toBeCloseTo(START + p.realized_pnl, 6);
  });

  test('stop exit books a loss', async () => {
    const id = 'coinbase:LIFEB-USD';
    setBook(id, 99.99, 100.01);
    const { orderId } = await paper.submitEntry(req(id));
    setBook(id, 97.5, 97.52);
    const p = await untilClosed(orderId);
    expect(p.exit_reason).toBe('stop');
    expect(p.realized_pnl).toBeLessThan(0);
  });

  test('time stop closes a flat or losing position that reaches neither stop nor target', async () => {
    const id = 'coinbase:LIFEC-USD';
    setBook(id, 99.99, 100.01);
    const { orderId } = await paper.submitEntry(req(id, { timeStopAt: Date.now() + 400 }));
    expect(posOf(orderId).status).toBe('open');
    await Bun.sleep(300);
    setBook(id, 99.9, 99.92);
    const p = await untilClosed(orderId);
    expect(p.exit_reason).toBe('time_stop');
  });

  test('a winner at its time stop stays open with the stop raised to lock in half the gain, then exits there in profit', async () => {
    const id = 'coinbase:LIFEG-USD';
    setBook(id, 99.99, 100.01);
    // the fill lands ~250 ms after submission, so the hold time is ~750 ms and the 3x hard cap ~2.25 s after the fill
    const { orderId } = await paper.submitEntry(req(id, { timeStopAt: Date.now() + 1000 }));
    const entry = (paper.order(orderId) as any).avg_price as number;
    await Bun.sleep(850);
    setBook(id, 103, 103.02); // +3% at the bid: past the timer and well in profit
    paper.monitor();
    await Bun.sleep(PAPER_CONFIG.latencyMs + 80);
    let p = posOf(orderId);
    expect(p.status).toBe('open');
    const meta = JSON.parse(p.meta);
    expect(meta.lockStop).toBeCloseTo(entry + 0.5 * (103 - entry), 9);
    expect(p.stop).toBe(98); // the initial stop (the trade's risk) is kept as it was
    paper.monitor(); // the next check waits a bar of the strategy's timeframe: the lock does not move tick by tick
    expect(JSON.parse(posOf(orderId).meta).lockStop).toBeCloseTo(meta.lockStop, 9);
    setBook(id, 101, 101.02); // falls back through the locked stop
    p = await untilClosed(orderId);
    expect(p.exit_reason).toBe('profit_lock');
    expect(p.realized_pnl).toBeGreaterThan(0);
  });

  test('a book from before the Mac slept neither locks in its old gain nor touches the trade at its timer', async () => {
    const id = 'coinbase:LIFESLEEP-USD';
    setBook(id, 99.99, 100.01);
    const { orderId } = await paper.submitEntry(req(id, { timeStopAt: Date.now() + 2000 }));
    const entry = (paper.order(orderId) as any).avg_price as number, pos = posOf(orderId).id;
    const orders = () => (getDb().query("SELECT COUNT(*) AS n FROM orders WHERE position_id=? AND intent='exit'").get(pos) as any).n;
    const before = orders();
    await Bun.sleep(1850); // the hold is ~1.75 s, so its 3x cap is well past the end of this test
    for (const [bid, ask] of [[104, 104.02], [99, 99.02], [97, 97.02], [107, 107.02]]) { // up, down, through the stop, past the target
      setBook(id, bid, ask, 100, 20, Date.now() - 4 * 3600_000);
      paper.monitor();
      await Bun.sleep(PAPER_CONFIG.latencyMs + 80);
      expect(posOf(orderId).status).toBe('open');
      expect(JSON.parse(posOf(orderId).meta ?? '{}').lockStop ?? null).toBeNull();
      expect(orders()).toBe(before); // no exit tried and rejected, so a resting take-profit is never cancelled for it
    }
    setBook(id, 101.5, 101.52); // the real price once the feed is back: still a winner, so half of this gain is locked
    paper.monitor();
    await Bun.sleep(PAPER_CONFIG.latencyMs + 80);
    expect(posOf(orderId).status).toBe('open');
    expect(JSON.parse(posOf(orderId).meta).lockStop).toBeCloseTo(entry + 0.5 * (101.5 - entry), 9);
    setBook(id, 97, 97.02);
    expect((await untilClosed(orderId)).status).toBe('closed');
  });

  test('an exit blocked by a stale book is retried and completes once the book is fresh', async () => {
    const id = 'coinbase:LIFED-USD';
    setBook(id, 99.99, 100.01);
    const { orderId } = await paper.submitEntry(req(id));
    setBook(id, 106.5, 106.52, 100, 20, Date.now() - 60_000); // target hit, but the quote is a minute old
    paper.monitor();
    await Bun.sleep(PAPER_CONFIG.latencyMs + 80);
    expect(posOf(orderId).status).toBe('open'); // never trade on stale data
    setBook(id, 106.5, 106.52);
    const p = await untilClosed(orderId);
    expect(p.status).toBe('closed');
    expect(p.exit_reason).toBe('target');
  });

  test('partial fills: a book that thins after approval fills partially; the remainder exits later', async () => {
    const id = 'coinbase:LIFEE-USD';
    setBook(id, 99.99, 100.01);
    const pending = paper.submitEntry(req(id)); // gate runs synchronously before the simulated latency
    setBook(id, 99.99, 100.01, 10, 6); // only 60 units offered when the fill happens
    const { orderId } = await pending;
    expect((paper.order(orderId) as any).status).toBe('partially_filled');
    expect(posOf(orderId).qty).toBeCloseTo(60, 9);
    setBook(id, 106.5, 106.52, 10, 4); // exit: only 40 units bid
    paper.monitor();
    await Bun.sleep(PAPER_CONFIG.latencyMs + 80);
    expect(posOf(orderId).status).toBe('open');
    expect(posOf(orderId).qty).toBeCloseTo(20, 9);
    setBook(id, 106.5, 106.52);
    const p = await untilClosed(orderId);
    expect(p.status).toBe('closed');
    const fills = getDb().query("SELECT SUM(f.qty) AS q FROM fills f JOIN orders o ON o.id=f.order_id WHERE o.position_id=? AND o.intent='exit'").get(p.id) as any;
    expect(fills.q).toBeCloseTo(60, 9);
    // realized P&L across both exit chunks = price gain on 60 units minus every fee paid, counted once
    const entry = paper.order(orderId) as any;
    const allFees = (getDb().query('SELECT SUM(f.fee) AS s FROM fills f JOIN orders o ON o.id=f.order_id WHERE o.position_id=?').get(p.id) as any).s;
    expect(p.fees).toBeCloseTo(allFees, 9);
    expect(p.realized_pnl).toBeCloseTo((p.exit_price - entry.avg_price) * 60 - allFees, 6);
  });

  test('kill switch blocks new entries; flatten closes open positions', async () => {
    const id = 'coinbase:LIFEF-USD';
    setBook(id, 99.99, 100.01);
    const { orderId } = await paper.submitEntry(req(id));
    paper.setKill(true, 'test');
    const blocked = await paper.submitEntry(req('coinbase:LIFEG-USD'));
    expect(blocked.decision.approved).toBe(false);
    expect(blocked.decision.checks.find((c) => c.name === 'kill_switch')?.pass).toBe(false);
    const r = await paper.flattenAll('test');
    expect(r.closed).toBe(1);
    expect(posOf(orderId).exit_reason).toBe('operator_flatten');
    paper.setKill(false, 'test');
  });

  test('open positions survive a restart', async () => {
    const id = 'coinbase:LIFEH-USD';
    setBook(id, 99.99, 100.01);
    const { orderId } = await paper.submitEntry(req(id));
    const cash = paper.cash;
    const open = [...paper.positions.values()].find((p) => p.entry_order_id === orderId)!;
    open.mfe = 0.05; open.mae = -0.02; // best / worst move so far, saved by the minute snapshot
    paper.snapshotEquity();
    paper.positions.clear();
    paper.init();
    const back = [...paper.positions.values()].find((p) => p.entry_order_id === orderId);
    expect(back).toBeDefined();
    expect(back!.mfe).toBe(0.05);
    expect(back!.mae).toBe(-0.02);
    expect(paper.cash).toBeCloseTo(cash, 6);
    await paper.flattenAll('test');
  });

  test('ledger reconciles: cash = start + realized P&L, and realized = sum of closed positions', () => {
    expect(paper.positions.size).toBe(0);
    const closed = getDb().query("SELECT SUM(realized_pnl) AS s, COUNT(*) AS n FROM positions WHERE status='closed'").get() as any;
    expect(closed.n).toBe(9);
    expect(paper.realized).toBeCloseTo(closed.s, 6);
    expect(paper.cash).toBeCloseTo(START + closed.s, 6);
  });
});
