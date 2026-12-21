// A displayed book that crosses a resting limit fills it once per displayed size. The sweep runs on every book update
// (throttled to 250 ms), and before this fix each pass filled the same unchanged level again: on Dec 16 a FARTCOIN
// entry took 6118.77 four times in about a second. Covers the entry buy and the take-profit sell.
import { beforeAll, describe, expect, test } from 'bun:test';
import type { BookLevel } from '../shared/types';
import { openDb, getDb } from '../server/core/db';
import { paper, PAPER_CONFIG, type EntryRequest } from '../server/trading/paper';
import { hub } from '../server/market/hub';
import { health } from '../server/market/health';

const ID = 'coinbase:XCRS-USD';
const lv = (p: number, s: number, n = 10, step = 0.01): BookLevel[] => Array.from({ length: n }, (_, i) => ({ p: +(p + i * step).toFixed(2), s }));
const setBook = (bids: BookLevel[], asks: BookLevel[]) => hub.onBook({ instrumentId: ID, valid: true, ts: Date.now(), bids, asks });
const req = (price: number): EntryRequest => ({
  intent: { clientOrderId: 'ax-cross-1', instrumentId: ID, asset: 'XCRS', side: 'buy', purpose: 'entry', refPrice: price,
    orderType: 'limit', limitPrice: price, stop: 98, target: 106, strategyId: 'trend_pullback@1.0.0', createdAt: Date.now(), mode: 'paper' },
  agent: 'test', confidence: 0.6, rationale: 'cross test', evidence: [], invalidation: 'stop', timeStopAt: Date.now() + 3600_000, strategyApproved: true, correlations: {},
});
const filled = (orderId: string) => (getDb().query('SELECT filled_qty FROM orders WHERE id=?').get(orderId) as any).filled_qty as number;
const fills = (orderId: string) => (getDb().query('SELECT COUNT(*) AS n FROM fills WHERE order_id=?').get(orderId) as any).n as number;
const sweep = (times: number) => { for (let i = 0; i < times; i++) paper.monitor(); };

let entryId = '', Q = 0;

beforeAll(() => {
  openDb(':memory:');
  paper.init();
  const h = health('coinbase'); h.up(); h.message();
  setInterval(() => h.message(), 200);
});

describe('book cross fills count each displayed size once', () => {
  test('entry buy: an unchanged crossing ask fills once; only added size fills again', async () => {
    setBook(lv(99.99, 1000, 20, -0.01), lv(100.01, 1000, 20)); // deep enough for the book-participation check
    const r = await paper.submitEntry(req(99.99));
    expect(r.decision.approved).toBe(true);
    entryId = r.orderId; Q = r.decision.qty;
    await Bun.sleep(PAPER_CONFIG.latencyMs + 50);

    const S = Q * 0.3, X = Q * 0.2;
    const bids = lv(99.98, 100, 10, -0.01);
    setBook(bids, [{ p: 99.99, s: S }, ...lv(100.0, 1000)]); // best ask = our bid, smaller than our order
    sweep(5);
    expect(filled(entryId)).toBeCloseTo(S, 9);
    expect(fills(entryId)).toBe(1);

    setBook(bids, [{ p: 99.99, s: S + X }, ...lv(100.0, 1000)]); // the level grows by X: only X is new
    sweep(5);
    expect(filled(entryId)).toBeCloseTo(S + X, 9);
    expect(fills(entryId)).toBe(2);

    // a new level through our price adds more than we still need: the rest fills at our price and the order is done
    setBook(bids, [{ p: 99.97, s: Q }, { p: 99.99, s: S + X }, ...lv(100.0, 1000)]);
    sweep(3);
    expect(filled(entryId)).toBeCloseTo(Q, 9);
    expect(paper.working.has(entryId)).toBe(false);
    const pos = getDb().query('SELECT qty, entry_price FROM positions WHERE entry_order_id=?').get(entryId) as any;
    expect(pos.qty).toBeCloseTo(Q, 9);
    expect(pos.entry_price).toBe(99.99);
  });

  test('take-profit sell: an unchanged crossing bid fills once; a cross that goes away and comes back fills again', async () => {
    const t = [...paper.working.values()].find((w) => w.kind === 'target')!;
    expect(t.side).toBe('sell');
    expect(t.price).toBe(106);
    await Bun.sleep(PAPER_CONFIG.latencyMs + 50);

    const S = Q * 0.3, X = Q * 0.2;
    const asks = lv(106.01, 1000);
    setBook([{ p: 106, s: S }, ...lv(105.99, 1000, 10, -0.01)], asks); // best bid = our target
    sweep(5);
    expect(filled(t.orderId)).toBeCloseTo(S, 9);
    expect(fills(t.orderId)).toBe(1);

    setBook([{ p: 106, s: S + X }, ...lv(105.99, 1000, 10, -0.01)], asks);
    sweep(5);
    expect(filled(t.orderId)).toBeCloseTo(S + X, 9);

    setBook(lv(105.99, 1000, 10, -0.01), asks); // no longer crossing
    sweep(2);
    expect(filled(t.orderId)).toBeCloseTo(S + X, 9);
    setBook([{ p: 106, s: S }, ...lv(105.99, 1000, 10, -0.01)], asks); // crosses again: new size
    sweep(5);
    expect(filled(t.orderId)).toBeCloseTo(2 * S + X, 9);
    expect(fills(t.orderId)).toBe(3);

    const pos = getDb().query('SELECT qty, status FROM positions WHERE entry_order_id=?').get(entryId) as any;
    expect(pos.status).toBe('open');
    expect(pos.qty).toBeCloseTo(Q - (2 * S + X), 9);
  });
});
