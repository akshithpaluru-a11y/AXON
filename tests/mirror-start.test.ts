// Starting the Alpaca paper mirror (server/broker/mirror.ts) when Alpaca is unreachable at first: it tries again with
// backoff instead of staying off until a restart, never subscribes or polls twice, never retries bad keys or a
// non-paper account, and one coin failing during recovery does not abort the start. Fake Alpaca, no network.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { openDb, getDb } from '../server/core/db';
import { paperBus } from '../server/trading/paper';
import { AlpacaMirror } from '../server/broker/mirror';

const env = { APCA_API_KEY_ID: 'PKTESTKEY', APCA_API_SECRET_KEY: 'sk-test-secret' };

function fakeAlpaca() {
  const f = {
    accountNumber: 'PA1234567890', accountFails: 0, accountStatus: 0, accountCalls: 0,
    positions: new Map<string, number>(), badOrders: new Set<string>(),
    calls: [] as { method: string; path: string }[],
  };
  const json = (b: unknown, status = 200) => new Response(b === null ? '' : JSON.stringify(b), { status });
  const fetch = async (url: string, init: RequestInit = {}) => {
    const method = init.method ?? 'GET', path = decodeURIComponent(new URL(url).pathname);
    f.calls.push({ method, path });
    if (path === '/v2/account') {
      f.accountCalls++;
      if (f.accountStatus) return json({ message: 'request is not authorized' }, f.accountStatus);
      if (f.accountFails > 0) { f.accountFails--; throw new TypeError('Unable to connect. Is the computer able to access the url?'); }
      return json({ id: 'acc', account_number: f.accountNumber, status: 'ACTIVE', crypto_status: 'ACTIVE', currency: 'USD', cash: '1000', equity: '1000', buying_power: '1000' });
    }
    if (path === '/v2/assets') return json(['MRA/USD', 'MRB/USD'].map((symbol) => ({ symbol, tradable: true, status: 'active', min_order_size: '0.001', min_trade_increment: '0.001', price_increment: '0.01' })));
    if (path === '/v2/orders' && method === 'GET') return json([]);
    if (path === '/v2/positions' && method === 'GET') return json([...f.positions].map(([symbol, qty]) => ({ symbol, qty: String(qty), avg_entry_price: '1' })));
    if (path.startsWith('/v2/positions/') && method === 'DELETE') {
      const k = path.split('/').pop()!, q = f.positions.get(k);
      if (!q) return json({ message: 'position not found' }, 404);
      f.positions.delete(k);
      return json({ id: `close-${k}`, client_order_id: `c-${k}`, status: 'filled', symbol: k, side: 'sell', type: 'market', qty: String(q), filled_qty: String(q), filled_avg_price: '50', limit_price: null, created_at: '' });
    }
    if (path.startsWith('/v2/orders/')) {
      const id = path.split('/').pop()!;
      if (f.badOrders.has(id)) return json({ message: 'internal server error' }, 500);
      return json({ message: 'order not found' }, 404);
    }
    return json({ message: `fake: no route ${method} ${path}` }, 404);
  };
  return { f, fetch };
}

const mirrors: AlpacaMirror[] = [];
const subs = () => ((paperBus as any).m.get('order')?.size ?? 0) + ((paperBus as any).m.get('position')?.size ?? 0);
async function until(ok: () => boolean, ms = 500) { for (let i = 0; i < ms / 5 && !ok(); i++) await Bun.sleep(5); }

beforeEach(() => { openDb(':memory:'); });
afterEach(() => { for (const m of mirrors.splice(0)) m.stop(); });

describe('alpaca mirror: a failed start', () => {
  test('is tried again until it connects, with exactly one subscription and one poll timer', async () => {
    const { f, fetch } = fakeAlpaca();
    f.accountFails = 2;
    const realSetInterval = globalThis.setInterval;
    let intervals = 0;
    (globalThis as any).setInterval = (...a: any[]) => { intervals++; return (realSetInterval as any)(...a); };
    try {
      const before = subs();
      const m = AlpacaMirror.fromEnv(env, fetch, { pollMs: 60_000, retryMs: 5, retryMaxMs: 40 });
      mirrors.push(m);
      let ready = 0;
      m.onReady = () => { ready++; };
      await m.start();
      expect(m.state).toBe('error');
      expect(ready).toBe(0);
      expect(m.reason).toContain('Unable to connect');
      expect(m.reason).toContain('trying again');
      expect(subs()).toBe(before); // nothing subscribed while it is not connected
      await until(() => m.state === 'ready');
      expect(m.state).toBe('ready');
      expect(f.accountCalls).toBe(3);
      expect(subs()).toBe(before + 2); // one 'order' and one 'position' listener
      expect(intervals).toBe(1);
      await m.start(); // a later start while running adds nothing
      await Bun.sleep(30);
      expect(subs()).toBe(before + 2);
      expect(intervals).toBe(1);
      expect(f.accountCalls).toBe(3);
      expect(ready).toBe(1); // told once, so the startup line can turn from fail to ok
      m.stop();
      expect(subs()).toBe(before);
    } finally { (globalThis as any).setInterval = realSetInterval; }
  });

  test('bad keys (401) are not retried', async () => {
    const { f, fetch } = fakeAlpaca();
    f.accountStatus = 401;
    const m = AlpacaMirror.fromEnv(env, fetch, { autoPoll: false, retryMs: 5 });
    mirrors.push(m);
    await m.start();
    await Bun.sleep(40);
    expect(m.state).toBe('error');
    expect(m.reason).not.toContain('trying again');
    expect(f.accountCalls).toBe(1);
  });

  test('a non-paper account is refused and not retried, and nothing is sent', async () => {
    const { f, fetch } = fakeAlpaca();
    f.accountNumber = '123456789';
    const m = AlpacaMirror.fromEnv(env, fetch, { autoPoll: false, retryMs: 5 });
    mirrors.push(m);
    await m.start();
    await Bun.sleep(40);
    expect(m.state).toBe('error');
    expect(m.reason).toContain('not an Alpaca paper account');
    expect(f.accountCalls).toBe(1);
    expect(f.calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });

  test('stop() cancels a pending retry', async () => {
    const { f, fetch } = fakeAlpaca();
    f.accountFails = 99;
    const m = AlpacaMirror.fromEnv(env, fetch, { autoPoll: false, retryMs: 10 });
    mirrors.push(m);
    await m.start();
    m.stop();
    await Bun.sleep(40);
    expect(f.accountCalls).toBe(1);
  });

  test('one coin failing during recovery does not abort the start; the others are still put right', async () => {
    const { f, fetch } = fakeAlpaca();
    const db = getDb();
    // MRA has an order Alpaca cannot report on right now; MRB was left over from a cycle AXON has since closed
    db.query("INSERT INTO broker_symbols (broker, symbol, instrument, state, cycle_id, since, updated_at) VALUES ('alpaca-paper','MRA/USD','coinbase:MRA-USD','active','cy-a',0,0)").run();
    db.query(`INSERT INTO broker_orders (id, ts, broker, cycle_id, role, symbol, side, type, qty, status, filled_qty, broker_order_id)
      VALUES ('bo-a', 0, 'alpaca-paper', 'cy-a', 'entry', 'MRA/USD', 'buy', 'limit', 1, 'new', 0, 'ord-bad')`).run();
    db.query("INSERT INTO broker_symbols (broker, symbol, instrument, state, cycle_id, since, updated_at) VALUES ('alpaca-paper','MRB/USD','coinbase:MRB-USD','active','cy-b',1,1)").run();
    db.query(`INSERT INTO broker_orders (id, ts, broker, cycle_id, role, symbol, side, type, qty, status, filled_qty, filled_avg_price, broker_order_id)
      VALUES ('bo-b', 1, 'alpaca-paper', 'cy-b', 'entry', 'MRB/USD', 'buy', 'limit', 2, 'filled', 2, 50, 'ord-b')`).run();
    f.badOrders.add('ord-bad');
    f.positions.set('MRBUSD', 2);
    const m = AlpacaMirror.fromEnv(env, fetch, { autoPoll: false, retryMs: 5 });
    mirrors.push(m);
    await m.start();
    expect(m.state).toBe('ready');
    expect(m.lastError?.msg).toContain('500');
    expect(f.positions.has('MRBUSD')).toBe(false); // MRB was still flattened after MRA failed
    expect(f.calls.some((c) => c.method === 'DELETE' && c.path === '/v2/positions/MRBUSD')).toBe(true);
  });
});
