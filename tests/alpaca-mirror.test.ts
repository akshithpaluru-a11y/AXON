// Alpaca paper mirror against a fake Alpaca API (no network). Checks the safety rails (paper endpoint and paper
// account only, keys never exposed), entry pricing and sizing, skipping coins held outside AXON, following AXON's
// cancels and exits, and restart cleanup that touches only the mirror's own orders.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Trade } from '../shared/types';
import { openDb, getDb } from '../server/core/db';
import { recentLogs } from '../server/core/util';
import { paper, type EntryRequest } from '../server/trading/paper';
import { hub } from '../server/market/hub';
import { health } from '../server/market/health';
import { alpacaConfigFromEnv, PAPER_BASE, DATA_BASE, fmtTo, type AlpacaOrder } from '../server/broker/alpaca';
import { AlpacaMirror, alpacaSymbolFor, mirrorComparison, recentBrokerOrders, floorTo, ceilTo } from '../server/broker/mirror';

const KEY = 'PKTESTKEYID0001';
const SECRET = 'sk-test-SECRET-do-not-leak-9f2c';

/** In-memory stand-in for Alpaca's paper trading + market data APIs. */
class FakeAlpaca {
  account = { id: 'acc', account_number: 'PA1234567890', status: 'ACTIVE', crypto_status: 'ACTIVE', currency: 'USD', cash: '100000', equity: '100000', buying_power: '200000', non_marginable_buying_power: '100000' };
  assets = new Map<string, any>();
  positions = new Map<string, number>(); // "BTCUSD" -> qty
  orders = new Map<string, AlpacaOrder>();
  quotes = new Map<string, { bp: number; ap: number }>();
  calls: { method: string; url: string; headers: Record<string, string> }[] = [];
  rejectSymbols = new Set<string>(); // POST /v2/orders for these returns Alpaca's real 403 business rejection
  private n = 0;

  addAsset(symbol: string, minQty = '0.001', qtyInc = '0.001', pxInc = '0.01') {
    this.assets.set(symbol, { symbol, tradable: true, status: 'active', min_order_size: minQty, min_trade_increment: qtyInc, price_increment: pxInc });
  }
  order(o: Partial<AlpacaOrder>): AlpacaOrder {
    const id = `ord-${++this.n}`;
    const full = { id, client_order_id: `c-${id}`, status: 'new', symbol: 'BTC/USD', side: 'buy', type: 'limit', qty: '1', filled_qty: '0', filled_avg_price: null, limit_price: null, created_at: new Date().toISOString(), ...o } as AlpacaOrder;
    this.orders.set(id, full);
    return full;
  }
  /** Simulate Alpaca filling an order (fully, at `price`). */
  fill(id: string, price: number) {
    const o = this.orders.get(id)!;
    const q = Number(o.qty);
    o.status = 'filled'; o.filled_qty = String(q); o.filled_avg_price = String(price);
    const k = o.symbol.replace('/', '');
    this.positions.set(k, +((this.positions.get(k) ?? 0) + (o.side === 'buy' ? q : -q)).toFixed(9));
    if ((this.positions.get(k) ?? 0) <= 0) this.positions.delete(k);
  }
  byClient(cid: string) { return [...this.orders.values()].find((o) => o.client_order_id === cid); }
  sent(side?: string) { return [...this.orders.values()].filter((o) => o.client_order_id.startsWith('axon-') && (!side || o.side === side)); }

  fetch = async (url: string, init: RequestInit = {}): Promise<Response> => {
    const method = init.method ?? 'GET';
    this.calls.push({ method, url, headers: { ...(init.headers as Record<string, string>) } });
    const json = (b: unknown, status = 200) => new Response(b === null ? '' : JSON.stringify(b), { status });
    const u = new URL(url);
    const path = decodeURIComponent(u.pathname);
    if (url.startsWith(DATA_BASE)) {
      const sym = u.searchParams.get('symbols')!;
      const q = this.quotes.get(sym);
      return json({ quotes: q ? { [sym]: { bp: q.bp, bs: 1, ap: q.ap, as: 1, t: new Date().toISOString() } } : {} });
    }
    if (path === '/v2/account') return json(this.account);
    if (path === '/v2/assets') return json([...this.assets.values()]);
    if (path === '/v2/positions' && method === 'GET') return json([...this.positions].map(([symbol, qty]) => ({ symbol, qty: String(qty), avg_entry_price: '1', asset_class: 'crypto' })));
    if (path.startsWith('/v2/positions/') && method === 'DELETE') {
      const k = path.split('/').pop()!;
      const held = this.positions.get(k);
      if (!held) return json({ message: 'position not found' }, 404);
      const sym = [...this.assets.keys()].find((s) => s.replace('/', '') === k)!;
      const o = this.order({ symbol: sym, side: 'sell', type: 'market', qty: String(held) });
      this.fill(o.id, this.quotes.get(sym)?.bp ?? 1);
      return json(o);
    }
    if (path === '/v2/orders' && method === 'GET') return json([...this.orders.values()].filter((o) => ['new', 'accepted', 'partially_filled'].includes(o.status)));
    if (path === '/v2/orders' && method === 'POST') {
      const b = JSON.parse(String(init.body));
      // Real Alpaca: decimal strings only, and crypto orders under $10 are refused with 403
      if (!/^\d+(\.\d+)?$/.test(b.qty) || (b.limit_price !== undefined && !/^\d+(\.\d+)?$/.test(b.limit_price))) return json({ message: 'invalid qty or limit_price' }, 422);
      const cost = Number(b.qty) * Number(b.limit_price ?? this.quotes.get(b.symbol)?.ap ?? 0);
      if (cost < 10 || this.rejectSymbols.has(b.symbol)) return json({ code: 40310000, message: 'cost basis must be >= minimal amount of order 10' }, 403);
      return json(this.order({ symbol: b.symbol, side: b.side, type: b.type, qty: b.qty, limit_price: b.limit_price ?? null, client_order_id: b.client_order_id }));
    }
    if (path === '/v2/orders:by_client_order_id') { const o = this.byClient(u.searchParams.get('client_order_id')!); return o ? json(o) : json({ message: 'not found' }, 404); }
    if (path.startsWith('/v2/orders/')) {
      const o = this.orders.get(path.split('/').pop()!);
      if (!o) return json({ message: 'order not found' }, 404);
      if (method === 'DELETE') {
        if (!['new', 'accepted', 'partially_filled'].includes(o.status)) return json({ message: 'order is not cancelable' }, 422);
        o.status = 'canceled';
        return json(null, 204);
      }
      return json(o);
    }
    return json({ message: `fake: no route ${method} ${path}` }, 404);
  };
}

const env = { APCA_API_KEY_ID: KEY, APCA_API_SECRET_KEY: SECRET };
const mirrors: AlpacaMirror[] = [];
async function startMirror(fake: FakeAlpaca) {
  const m = AlpacaMirror.fromEnv(env, fake.fetch, { autoPoll: false });
  mirrors.push(m);
  await m.start();
  return m;
}

function setBook(id: string, bid: number, ask: number) {
  hub.onBook({ instrumentId: id, valid: true, ts: Date.now(),
    bids: Array.from({ length: 20 }, (_, i) => ({ p: +(bid - i * 0.01).toFixed(2), s: 100 })),
    asks: Array.from({ length: 20 }, (_, i) => ({ p: +(ask + i * 0.01).toFixed(2), s: 100 })) });
}
let n = 0, tn = 0;
const req = (id: string, price: number, o: Partial<EntryRequest> = {}): EntryRequest => ({
  intent: { clientOrderId: `ax-mirror-${++n}`, instrumentId: id, asset: id.split(':')[1].split('-')[0], side: 'buy', purpose: 'entry', refPrice: price,
    orderType: 'limit', limitPrice: price, stop: 98, target: 106, strategyId: 'trend_pullback@1.0.0', createdAt: Date.now(), mode: 'paper' },
  agent: 'test', confidence: 0.6, rationale: 'mirror test', evidence: [], invalidation: 'stop', timeStopAt: Date.now() + 3600_000, strategyApproved: true, correlations: {}, ...o,
});
const tradeThrough = (id: string, price: number): Trade =>
  ({ instrumentId: id, id: `mt${++tn}`, price, size: 1, side: 'sell', sideMethod: 'exchange', ts: Date.now() + 1000, recv: Date.now() });

beforeAll(() => {
  openDb(':memory:');
  paper.init();
  const h = health('coinbase'); h.up(); h.message();
  setInterval(() => h.message(), 200);
});
afterAll(() => { for (const m of mirrors) m.stop(); });

describe('alpaca: safety rails', () => {
  test('only the paper endpoint is accepted; keys are required; the mirror can be switched off', () => {
    expect(alpacaConfigFromEnv({ ...env, APCA_API_BASE_URL: 'https://api.alpaca.markets' })).toMatchObject({ ok: false, state: 'refused' });
    expect(alpacaConfigFromEnv({ ...env, APCA_API_BASE_URL: 'https://paper-api.alpaca.markets/v2' }).ok).toBe(true);
    expect(alpacaConfigFromEnv({ APCA_API_KEY_ID: KEY })).toMatchObject({ ok: false, state: 'no_keys' });
    expect(alpacaConfigFromEnv({ ...env, AXON_ALPACA: 'off' })).toMatchObject({ ok: false, state: 'off' });
    expect(PAPER_BASE).toBe('https://paper-api.alpaca.markets');
  });

  test('a non-paper account is refused before anything is sent', async () => {
    const fake = new FakeAlpaca();
    fake.account.account_number = '123456789'; // live accounts do not start with PA
    const m = await startMirror(fake);
    expect(m.state).toBe('error');
    expect(m.reason).toContain('not an Alpaca paper account');
    expect(fake.calls.filter((c) => c.method !== 'GET')).toEqual([]);
  });

  test('a configured mirror reports connecting, not off, before AXON finishes starting', () => {
    const m = AlpacaMirror.fromEnv(env, new FakeAlpaca().fetch, { autoPoll: false });
    expect(m.state).toBe('connecting');
    expect(AlpacaMirror.fromEnv({}, undefined, { autoPoll: false }).state).toBe('no_keys');
  });

  test('rounding helpers floor quantities and buy prices, and ceil sell prices, to the increment', () => {
    expect(floorTo(23786.6, 1e-9)).toBe(23786.6);        // Alpaca's real 1e-9 step: no float drift to 23786.599999999
    expect(ceilTo(106.0000000021, 1e-9)).toBe(106.000000002);
    expect(fmtTo(5e-7, 1e-9)).toBe('0.0000005');          // never "5e-7"
    expect(fmtTo(23786.6, 1e-9)).toBe('23786.6');
    expect(floorTo(0.123456789, 0.001)).toBe(0.123);
    expect(floorTo(99.999, 0.01)).toBe(99.99);
    expect(ceilTo(106.001, 0.01)).toBe(106.01);
    expect(ceilTo(106, 0.01)).toBe(106);
    expect(alpacaSymbolFor('coinbase:BTC-USD')).toBe('BTC/USD');
    expect(alpacaSymbolFor('kraken:BTC/USD')).toBeNull();
  });
});

describe('alpaca: following AXON', () => {
  test('a limit entry rests at min(AXON limit, Alpaca bid), rounded to Alpaca increments', async () => {
    const fake = new FakeAlpaca();
    fake.addAsset('MRA/USD'); fake.addAsset('MRB/USD');
    fake.quotes.set('MRA/USD', { bp: 99.953, ap: 100.05 }); // Alpaca's bid is below AXON's
    fake.quotes.set('MRB/USD', { bp: 100.2, ap: 100.3 });   // Alpaca's bid is above AXON's limit
    const m = await startMirror(fake);
    expect(m.state).toBe('ready');
    setBook('coinbase:MRA-USD', 99.99, 100.01);
    const a = await paper.submitEntry(req('coinbase:MRA-USD', 99.99));
    setBook('coinbase:MRB-USD', 99.99, 100.01);
    const b = await paper.submitEntry(req('coinbase:MRB-USD', 99.99));
    await m.idle();
    const oa = fake.sent().find((o) => o.symbol === 'MRA/USD')!;
    const ob = fake.sent().find((o) => o.symbol === 'MRB/USD')!;
    expect(oa.limit_price).toBe('99.95');   // floored Alpaca bid: passive on Alpaca
    expect(ob.limit_price).toBe('99.99');   // never pays more than AXON decided
    expect(oa.type).toBe('limit');
    expect(oa.client_order_id.startsWith('axon-')).toBe(true);
    const axonQty = (paper.order(a.orderId) as any).qty;
    expect(Number(oa.qty)).toBe(floorTo(axonQty, 0.001));
    expect(Number(oa.qty)).toBeLessThanOrEqual(axonQty);
    // AXON's entries expire: the mirror cancels its own
    for (const id of [a.orderId, b.orderId]) paper.working.get(id)!.expiresAt = 0;
    paper.monitor();
    await m.idle();
    expect(fake.orders.get(oa.id)!.status).toBe('canceled');
    expect(fake.orders.get(ob.id)!.status).toBe('canceled');
    m.stop();
  });

  test('a coin the account already holds from outside AXON is skipped, with the reason recorded', async () => {
    const fake = new FakeAlpaca();
    fake.addAsset('MRC/USD');
    fake.quotes.set('MRC/USD', { bp: 99.9, ap: 100.1 });
    fake.positions.set('MRCUSD', 5); // the user's own position
    const m = await startMirror(fake);
    setBook('coinbase:MRC-USD', 99.99, 100.01);
    const { orderId } = await paper.submitEntry(req('coinbase:MRC-USD', 99.99));
    await m.idle();
    expect(fake.calls.some((c) => c.method === 'POST')).toBe(false);
    const row = getDb().query("SELECT * FROM broker_orders WHERE axon_order_id=?").get(orderId) as any;
    expect(row.status).toBe('skipped');
    expect(row.error).toContain('outside AXON');
    paper.working.get(orderId)!.expiresAt = 0; paper.monitor();
    await m.idle();
    expect(fake.positions.get('MRCUSD')).toBe(5); // untouched
    m.stop();
  });

  test('full cycle: entry fill → take-profit for what Alpaca holds → AXON stop → cancel + close on Alpaca', async () => {
    const fake = new FakeAlpaca();
    fake.addAsset('MRD/USD');
    fake.quotes.set('MRD/USD', { bp: 99.98, ap: 100.02 });
    const m = await startMirror(fake);
    const id = 'coinbase:MRD-USD';
    setBook(id, 99.99, 100.01);
    const { orderId } = await paper.submitEntry(req(id, 99.99));
    await m.idle();
    const entry = fake.sent('buy')[0];
    // AXON fills (trade-through), opens the position and rests its take-profit at 106
    paper.onTrade(tradeThrough(id, 99.97));
    await m.idle();
    const pos = [...paper.positions.values()].find((p) => p.entry_order_id === orderId)!;
    expect(pos).toBeTruthy();
    expect(fake.sent('sell').length).toBe(0); // Alpaca holds nothing yet: no take-profit
    // Alpaca fills our entry; Alpaca takes its fee in the coin, so the position is a little smaller
    fake.fill(entry.id, 99.98);
    fake.positions.set('MRDUSD', +(Number(entry.qty) * 0.9975).toFixed(9));
    await m.tick();
    const tp = fake.sent('sell')[0];
    expect(tp.type).toBe('limit');
    expect(tp.limit_price).toBe('106');
    expect(Number(tp.qty)).toBe(floorTo(Number(entry.qty) * 0.9975, 0.001)); // what Alpaca actually holds
    // AXON's stop fires: its take-profit is cancelled, the position closes at market
    setBook(id, 97.5, 97.52);
    fake.quotes.set('MRD/USD', { bp: 97.4, ap: 97.6 }); // Alpaca's own price at the exit
    const heldAtExit = fake.positions.get('MRDUSD')!;
    await paper.exit(pos.id, 'stop');
    await m.idle();
    expect(fake.orders.get(tp.id)!.status).toBe('canceled');
    expect(fake.positions.has('MRDUSD')).toBe(false); // closed
    // the fake fills the closing order at once, so the next reconcile already sees the coin flat
    expect((getDb().query("SELECT state FROM broker_symbols WHERE symbol='MRD/USD'").get() as any).state).toBe('flat');
    const roles = (getDb().query("SELECT role, side, status FROM broker_orders WHERE symbol='MRD/USD' ORDER BY ts").all() as any[]).map((r) => `${r.role}:${r.status}`);
    expect(roles).toEqual(['entry:filled', 'target:canceled', 'exit:filled']);
    const c = mirrorComparison().find((r) => r.axonOrderId === orderId)!;
    expect(c.alpaca.status).toBe('closed');
    expect(c.alpaca.entryPrice).toBe(99.98);
    expect(c.sim.exitReason).toBe('stop');
    expect(c.alpaca.exitPrice).toBe(97.4);
    expect(c.alpaca.exitQty).toBeCloseTo(heldAtExit, 9); // closePosition sold the fee-reduced qty...
    expect(heldAtExit).toBeLessThan(Number(entry.qty));
    // ...but gross P&L is price-only on the quantity bought, like AXON's: the coin fee is not counted as a price loss
    expect(c.alpaca.grossPnl).toBeCloseTo((97.4 - 99.98) * Number(entry.qty), 6);
    expect(c.sim.grossPnl).toBeCloseTo((c.sim.exitPrice! - c.sim.entryPrice!) * c.sim.entryQty, 6); // same basis for AXON
    m.stop();
  });

  test('restart: cancels only the mirror’s own open orders and flattens only coins it opened that AXON no longer holds', async () => {
    const fake = new FakeAlpaca();
    fake.addAsset('MRE/USD'); fake.addAsset('MRF/USD');
    fake.quotes.set('MRE/USD', { bp: 50, ap: 50.1 });
    const mine = fake.order({ symbol: 'MRE/USD', client_order_id: 'axon-e-left-over', status: 'new' });
    const users = fake.order({ symbol: 'MRF/USD', client_order_id: 'my-own-order', status: 'new' });
    fake.positions.set('MREUSD', 2);  // left from a mirror cycle AXON has since closed
    fake.positions.set('MRFUSD', 7);  // the user's
    getDb().query("INSERT INTO broker_symbols (broker, symbol, instrument, state, cycle_id, since, updated_at) VALUES ('alpaca-paper','MRE/USD','coinbase:MRE-USD','active','cy-old',0,0)").run();
    getDb().query(`INSERT INTO broker_orders (id, ts, broker, cycle_id, role, symbol, side, type, qty, status, filled_qty, filled_avg_price, broker_order_id)
      VALUES ('bo-old', 0, 'alpaca-paper', 'cy-old', 'entry', 'MRE/USD', 'buy', 'limit', 2, 'filled', 2, 50, 'ord-x')`).run();
    const m = await startMirror(fake);
    expect(fake.orders.get(mine.id)!.status).toBe('canceled');
    expect(fake.orders.get(users.id)!.status).toBe('new');
    expect(fake.positions.has('MREUSD')).toBe(false);
    expect(fake.positions.get('MRFUSD')).toBe(7);
    m.stop();
  });

  test("Alpaca's 403 on one order is a rejection, not bad keys: the mirror keeps running; orders under $10 are skipped", async () => {
    const fake = new FakeAlpaca();
    fake.addAsset('MRG/USD'); fake.addAsset('MRH/USD');
    fake.quotes.set('MRG/USD', { bp: 99.9, ap: 100.1 });
    fake.quotes.set('MRH/USD', { bp: 0.0001, ap: 0.0002 }); // an absurd Alpaca bid makes the order worth under $10
    fake.rejectSymbols.add('MRG/USD');
    const m = await startMirror(fake);
    setBook('coinbase:MRG-USD', 99.99, 100.01);
    const g = await paper.submitEntry(req('coinbase:MRG-USD', 99.99));
    setBook('coinbase:MRH-USD', 99.99, 100.01);
    const h = await paper.submitEntry(req('coinbase:MRH-USD', 99.99));
    await m.idle();
    expect(m.state).toBe('ready');
    const rg = getDb().query('SELECT * FROM broker_orders WHERE axon_order_id=?').get(g.orderId) as any;
    expect(rg.status).toBe('rejected');
    expect(rg.error).toContain('minimal amount');
    expect((getDb().query("SELECT state FROM broker_symbols WHERE symbol='MRG/USD'").get() as any).state).toBe('flat');
    const rh = getDb().query('SELECT * FROM broker_orders WHERE axon_order_id=?').get(h.orderId) as any;
    expect(rh.status).toBe('skipped');
    expect(rh.error).toContain('$10 minimum');
    for (const id of [g.orderId, h.orderId]) paper.working.get(id)!.expiresAt = 0;
    paper.monitor();
    await m.idle();
    m.stop();
  });

  test('keys are sent only as headers to Alpaca hosts and never appear in status, API data, records or logs', async () => {
    const fake = new FakeAlpaca();
    const m = await startMirror(fake);
    fake.account.account_number = 'PA1'; // force a later error path to be logged
    for (const c of fake.calls) {
      expect(c.url.startsWith(PAPER_BASE) || c.url.startsWith(DATA_BASE)).toBe(true);
      expect(c.url).not.toContain(SECRET);
      expect(c.headers['APCA-API-SECRET-KEY']).toBe(SECRET);
    }
    const bad = AlpacaMirror.fromEnv(env, async () => new Response(JSON.stringify({ message: 'forbidden' }), { status: 403 }), { autoPoll: false });
    mirrors.push(bad);
    await bad.start();
    expect(bad.state).toBe('error');
    const everything = JSON.stringify([m.status(), bad.status(), mirrorComparison(200), recentBrokerOrders(500), recentLogs(2000),
      getDb().query('SELECT * FROM broker_orders').all(), getDb().query('SELECT * FROM audit_log').all()]);
    expect(everything).not.toContain(SECRET);
    expect(everything).not.toContain(KEY);
    m.stop();
  });
});
