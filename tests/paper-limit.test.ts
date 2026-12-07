// Resting limit orders in the paper engine: post-only entry, queue position, trade-driven fills, trade-through,
// book cross, expiry, resting take-profit, stop superseding the take-profit, kill switch, restart, ledger.
// Trades are fed straight into paper.onTrade so every fill is deterministic.
import { beforeAll, describe, expect, test } from 'bun:test';
import type { Trade } from '../shared/types';
import { openDb, getDb } from '../server/core/db';
import { paper, PAPER_CONFIG, type EntryRequest } from '../server/trading/paper';
import { hub } from '../server/market/hub';
import { health } from '../server/market/health';

const MAKER = PAPER_CONFIG.makerFee;
const START = PAPER_CONFIG.startingCash;

function setBook(id: string, bid: number, ask: number, size = 100, levels = 20, ts = Date.now()) {
  hub.onBook({
    instrumentId: id, valid: true, ts,
    bids: Array.from({ length: levels }, (_, i) => ({ p: +(bid - i * 0.01).toFixed(2), s: size })),
    asks: Array.from({ length: levels }, (_, i) => ({ p: +(ask + i * 0.01).toFixed(2), s: size })),
  });
}
let n = 0, tn = 0;
const req = (id: string, price: number, o: Partial<EntryRequest> = {}): EntryRequest => ({
  intent: { clientOrderId: `ax-limit-${++n}`, instrumentId: id, asset: id.split(':')[1].split('-')[0], side: 'buy', purpose: 'entry', refPrice: price,
    orderType: 'limit', limitPrice: price, stop: 98, target: 106, strategyId: 'trend_pullback@1.0.0', createdAt: Date.now(), mode: 'paper' },
  agent: 'test', confidence: 0.6, rationale: 'limit test', evidence: [], invalidation: 'stop', timeStopAt: Date.now() + 3600_000, strategyApproved: true, correlations: {}, ...o,
});
/** A trade printed `after` ms from now (default: after the order's simulated latency, so it can fill). */
const trade = (id: string, price: number, size: number, side: 'buy' | 'sell' | 'unknown', after = 1000): Trade =>
  ({ instrumentId: id, id: `t${++tn}`, price, size, side, sideMethod: side === 'unknown' ? 'unknown' : 'exchange', ts: Date.now() + after, recv: Date.now() });
const order = (id: string) => paper.order(id) as any;
const posOf = (orderId: string) => getDb().query('SELECT * FROM positions WHERE entry_order_id=?').get(orderId) as any;
const events = (orderId: string) => (getDb().query('SELECT to_status FROM order_events WHERE order_id=? ORDER BY rowid').all(orderId) as any[]).map((e) => e.to_status);
const targetOf = (positionId: string) => [...paper.working.values()].find((w) => w.kind === 'target' && w.positionId === positionId);

beforeAll(() => {
  openDb(':memory:');
  paper.init();
  const h = health('coinbase'); h.up(); h.message();
  setInterval(() => h.message(), 200);
});

describe('limit orders', () => {
  test('post-only: a buy limit at or above the best ask is rejected by the gate', async () => {
    const id = 'coinbase:LIMA-USD';
    setBook(id, 99.99, 100.01);
    const { decision } = await paper.submitEntry(req(id, 100.01));
    expect(decision.approved).toBe(false);
    expect(decision.checks.find((c) => c.name === 'limit_price')?.pass).toBe(false);
    expect(paper.working.size).toBe(0);
  });

  test('entry rests at the bid behind the displayed queue; no fill and no position yet', async () => {
    const id = 'coinbase:LIMB-USD';
    setBook(id, 99.99, 100.01);
    const { orderId, decision } = await paper.submitEntry(req(id, 99.99));
    expect(decision.approved).toBe(true);
    expect(decision.checks.find((c) => c.name === 'slippage')?.detail).toContain('fill not guaranteed');
    expect(events(orderId)).toEqual(['new', 'approved', 'submitted', 'working']);
    expect(order(orderId).type).toBe('limit');
    expect(order(orderId).limit_price).toBe(99.99);
    expect(paper.working.get(orderId)?.queueAhead).toBe(100);
    expect(posOf(orderId)).toBeNull();
    expect(paper.cash).toBe(START);
  });

  test('queue model: only sell-aggressor prints at our price after activation consume the queue; the overflow fills us', () => {
    const id = 'coinbase:LIMB-USD';
    const o = getDb().query("SELECT id, qty FROM orders WHERE instrument=? AND status='working'").get(id) as any;
    paper.onTrade(trade(id, 99.99, 500, 'sell', -5000)); // printed before we were active: ignored
    paper.onTrade(trade(id, 99.99, 500, 'buy'));         // buyer-initiated: does not trade against bids
    paper.onTrade(trade(id, 99.99, 500, 'unknown'));     // unknown side: never assumed to hit us
    paper.onTrade(trade(id, 100.0, 500, 'sell'));        // above our price: not ours
    expect(paper.working.get(o.id)?.queueAhead).toBe(100);
    paper.onTrade(trade(id, 99.99, 60, 'sell'));
    expect(paper.working.get(o.id)?.queueAhead).toBe(40);
    expect(posOf(o.id)).toBeNull();
    paper.onTrade(trade(id, 99.99, 100, 'sell')); // 40 clears the queue, 60 fills us
    const p = posOf(o.id);
    expect(p.qty).toBeCloseTo(60, 9);
    expect(p.entry_price).toBe(99.99);
    expect(order(o.id).status).toBe('working');
    const f = getDb().query('SELECT * FROM fills WHERE order_id=?').get(o.id) as any;
    expect(f.liquidity).toBe('maker');
    expect(f.fee).toBeCloseTo(99.99 * 60 * MAKER, 9);
    expect(paper.cash).toBeCloseTo(START - 99.99 * 60 * (1 + MAKER), 6);
    expect(targetOf(p.id)).toBeUndefined(); // take-profit waits until the entry is complete
  });

  test('a trade through our price fills the remainder at our price; the take-profit is then placed', () => {
    const id = 'coinbase:LIMB-USD';
    const o = getDb().query("SELECT id, qty FROM orders WHERE instrument=? AND intent='entry' AND type='limit' AND status='working'").get(id) as any;
    paper.onTrade(trade(id, 99.95, 1, 'sell')); // size is irrelevant: a print below our bid means our level was cleared
    expect(order(o.id).status).toBe('filled');
    const p = posOf(o.id);
    expect(p.qty).toBeCloseTo(o.qty, 9);
    expect(p.entry_price).toBe(99.99); // never better than our limit
    const t = targetOf(p.id)!;
    expect(t.price).toBe(106);
    expect(t.qty).toBeCloseTo(o.qty, 9);
    expect(order(t.orderId).type).toBe('limit');
    expect(order(t.orderId).status).toBe('working');
  });

  test('the bid touching the target is not a fill; a print above the target fills the resting take-profit as maker', () => {
    const id = 'coinbase:LIMB-USD';
    const entry = getDb().query("SELECT * FROM orders WHERE instrument=? AND intent='entry' AND status='filled'").get(id) as any;
    const p0 = posOf(entry.id);
    const t = targetOf(p0.id)!;
    paper.onTrade(trade(id, 106, 1000, 'buy')); // at our price, but the level was not visible when we joined
    expect(posOf(entry.id).status).toBe('open');
    paper.onTrade(trade(id, 106.02, 5, 'buy'));
    const p = posOf(entry.id);
    expect(p.status).toBe('closed');
    expect(p.exit_reason).toBe('target');
    expect(p.exit_price).toBe(106);
    expect(order(t.orderId).status).toBe('filled');
    const fills = getDb().query('SELECT f.fee, f.liquidity FROM fills f JOIN orders o ON o.id=f.order_id WHERE o.position_id=?').all(p.id) as any[];
    expect(fills.every((f) => f.liquidity === 'maker')).toBe(true);
    const fees = fills.reduce((a, f) => a + f.fee, 0);
    expect(p.fees).toBeCloseTo(fees, 9);
    expect(p.realized_pnl).toBeCloseTo((106 - 99.99) * entry.qty - fees, 6);
    expect(paper.positions.size).toBe(0);
    expect(paper.working.size).toBe(0);
  });

  test('the displayed book crossing our bid fills us at our price', async () => {
    const id = 'coinbase:LIMC-USD';
    setBook(id, 99.99, 100.01);
    const { orderId } = await paper.submitEntry(req(id, 99.99));
    await Bun.sleep(PAPER_CONFIG.latencyMs + 50);
    setBook(id, 99.9, 99.95, 1000); // asks now at and below our bid
    paper.monitor();
    expect(order(orderId).status).toBe('filled');
    expect(posOf(orderId).entry_price).toBe(99.99);
  });

  test('a stop exits at market and cancels the resting take-profit first', async () => {
    const id = 'coinbase:LIMC-USD';
    const entry = getDb().query("SELECT id FROM orders WHERE instrument=? AND intent='entry'").get(id) as any;
    const t = targetOf(posOf(entry.id).id)!;
    setBook(id, 97.5, 97.52);
    paper.monitor();
    await Bun.sleep(PAPER_CONFIG.latencyMs + 80);
    const p = posOf(entry.id);
    expect(p.status).toBe('closed');
    expect(p.exit_reason).toBe('stop');
    expect(order(t.orderId).status).toBe('cancelled');
    expect(events(t.orderId).at(-1)).toBe('cancelled');
    const exitFill = getDb().query("SELECT f.liquidity FROM fills f JOIN orders o ON o.id=f.order_id WHERE o.position_id=? AND o.intent='exit'").get(p.id) as any;
    expect(exitFill.liquidity).toBe('taker');
  });

  test('an unfilled entry expires after its TTL with no position', async () => {
    const id = 'coinbase:LIMD-USD';
    setBook(id, 99.99, 100.01);
    const { orderId } = await paper.submitEntry(req(id, 99.99));
    paper.working.get(orderId)!.expiresAt = Date.now() - 1;
    paper.monitor();
    expect(order(orderId).status).toBe('cancelled');
    expect(posOf(orderId)).toBeNull();
    expect(paper.working.has(orderId)).toBe(false);
  });

  test('a partly filled entry that expires keeps its position and gets a take-profit for that size', async () => {
    const id = 'coinbase:LIME-USD';
    setBook(id, 99.99, 100.01);
    const { orderId } = await paper.submitEntry(req(id, 99.99));
    paper.onTrade(trade(id, 99.99, 130, 'sell')); // 100 queue ahead, 30 to us
    paper.working.get(orderId)!.expiresAt = Date.now() - 1;
    paper.monitor();
    expect(order(orderId).status).toBe('partially_filled');
    const p = posOf(orderId);
    expect(p.qty).toBeCloseTo(30, 9);
    expect(targetOf(p.id)?.qty).toBeCloseTo(30, 9);
  });

  test('a resting entry reserves exposure: a second entry on the same instrument is refused', async () => {
    const id = 'coinbase:LIMF-USD';
    setBook(id, 99.99, 100.01);
    await paper.submitEntry(req(id, 99.99));
    const second = await paper.submitEntry(req(id, 99.98));
    expect(second.decision.approved).toBe(false);
    expect(second.decision.checks.find((c) => c.name === 'already_holding')?.pass).toBe(false);
  });

  test('kill switch cancels resting entries but keeps take-profits (they only reduce risk)', () => {
    const entries = [...paper.working.values()].filter((w) => w.kind === 'entry');
    const targets = [...paper.working.values()].filter((w) => w.kind === 'target');
    expect(entries.length).toBeGreaterThan(0);
    expect(targets.length).toBeGreaterThan(0);
    paper.setKill(true, 'test');
    expect([...paper.working.values()].filter((w) => w.kind === 'entry').length).toBe(0);
    for (const t of targets) expect(paper.working.has(t.orderId)).toBe(true);
    for (const e of entries) expect(order(e.orderId).status).toBe('cancelled');
    paper.setKill(false, 'test');
  });

  test('restart: resting orders are cancelled (not retried) and open positions get a fresh take-profit', () => {
    const id = 'coinbase:LIME-USD';
    const entry = getDb().query("SELECT id FROM orders WHERE instrument=? AND intent='entry'").get(id) as any;
    const pos = posOf(entry.id);
    const before = targetOf(pos.id)!;
    paper.init();
    expect(order(before.orderId).status).toBe('cancelled');
    const ev = getDb().query('SELECT detail FROM order_events WHERE order_id=? ORDER BY rowid DESC LIMIT 1').get(before.orderId) as any;
    expect(ev.detail).toContain('restart_recovery');
    const after = targetOf(pos.id)!;
    expect(after.orderId).not.toBe(before.orderId);
    expect(after.qty).toBeCloseTo(30, 9);
    expect(order(after.orderId).client_order_id).not.toBe(order(before.orderId).client_order_id);
  });

  test('ledger reconciles after flattening: cash = start + realized, realized = sum of closed positions', async () => {
    setBook('coinbase:LIME-USD', 100.5, 100.52);
    const r = await paper.flattenAll('test');
    expect(r.closed).toBe(r.requested);
    expect(paper.positions.size).toBe(0);
    expect(paper.working.size).toBe(0);
    const closed = getDb().query("SELECT SUM(realized_pnl) AS s FROM positions WHERE status='closed'").get() as any;
    expect(paper.realized).toBeCloseTo(closed.s, 6);
    expect(paper.cash).toBeCloseTo(START + closed.s, 6);
    const allFees = (getDb().query('SELECT SUM(fee) AS s FROM fills').get() as any).s;
    const closedFees = (getDb().query("SELECT SUM(fees) AS s FROM positions WHERE status='closed'").get() as any).s;
    expect(closedFees).toBeCloseTo(allFees, 9);
  });
});
