// Paper ledger: idempotent client order ids, rejected orders persisted with reasons, restart recovery.
import { beforeAll, describe, expect, test } from 'bun:test';
import { openDb, getDb } from '../server/core/db';
import { paper } from '../server/trading/paper';
import type { EntryRequest } from '../server/trading/paper';

beforeAll(() => { openDb(':memory:'); paper.init(); });

const req = (cid: string): EntryRequest => ({
  intent: { clientOrderId: cid, instrumentId: 'coinbase:BTC-USD', asset: 'BTC', side: 'buy', purpose: 'entry', refPrice: 100, stop: 98, target: 106, strategyId: 'trend_pullback', createdAt: Date.now(), mode: 'paper' },
  agent: 'test', confidence: 0.6, rationale: 'test', evidence: [], invalidation: 'stop', timeStopAt: Date.now() + 3600_000, strategyApproved: true, correlations: {},
});

describe('paper engine', () => {
  test('without a live venue and book the gate rejects, and the rejection is persisted with reasons', async () => {
    const { orderId, decision } = await paper.submitEntry(req('ax-test-1'));
    expect(decision.approved).toBe(false);
    const row = getDb().query('SELECT status, reject_reason FROM orders WHERE id=?').get(orderId) as any;
    expect(row.status).toBe('rejected');
    expect(row.reject_reason).toContain('venue_health');
    expect(row.reject_reason).toContain('book_valid');
  });
  test('the same clientOrderId never creates a second order', async () => {
    await paper.submitEntry(req('ax-test-2'));
    const again = await paper.submitEntry(req('ax-test-2'));
    expect(again.orderId).toBe('');
    expect(again.decision.checks.find((c) => c.name === 'duplicate')?.pass).toBe(false);
    const n = (getDb().query('SELECT COUNT(*) AS n FROM orders WHERE client_order_id=?').get('ax-test-2') as any).n;
    expect(n).toBe(1);
  });
  test('restart recovery cancels in-flight orders instead of retrying them', () => {
    getDb().query("INSERT INTO orders (id, client_order_id, ts, instrument, side, type, qty, status, mode, intent, updated_at) VALUES ('o-stuck','ax-stuck',?, 'coinbase:BTC-USD','buy','market',1,'submitted','paper','entry',?)").run(Date.now(), Date.now());
    const r = paper.init();
    expect(r.recoveredOrders).toBe(1);
    const row = getDb().query("SELECT status FROM orders WHERE id='o-stuck'").get() as any;
    expect(row.status).toBe('cancelled');
    const ev = getDb().query("SELECT detail FROM order_events WHERE order_id='o-stuck' ORDER BY ts DESC LIMIT 1").get() as any;
    expect(ev.detail).toContain('restart_recovery');
  });
  test('risk policy changes need a reason, known numeric fields, and no leverage', () => {
    expect(() => paper.updatePolicy({ maxSpreadBps: 20 }, 'test', '')).toThrow('reason');
    expect(() => paper.updatePolicy({ bogus: 1 } as any, 'test', 'x')).toThrow('unknown policy field');
    expect(() => paper.updatePolicy({ leverage: 3 }, 'test', 'x')).toThrow('leverage');
    const v = paper.policyVersion;
    const r = paper.updatePolicy({ maxSpreadBps: 10 }, 'test', 'tighter spread');
    expect(r.version).toBe(v + 1);
    expect(paper.policy.maxSpreadBps).toBe(10);
  });
  test('live trading is not reachable: the engine only runs in paper mode', () => {
    expect(paper.mode).toBe('paper');
  });
});
