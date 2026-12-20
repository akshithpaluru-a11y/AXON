// The 200-day trend rule on SPY and QQQ (server/broker/equity-trend.ts) against a fake Yahoo and a fake Alpaca paper API.
import { beforeEach, describe, expect, test } from 'bun:test';
import { openDb, getDb } from '../server/core/db';
import { AlpacaClient } from '../server/broker/alpaca';
import { EquityTrend, TREND, brokerSymbol, closedBars, nyClock, trendSignal, type Daily, type Sleeve } from '../server/broker/equity-trend';

const FRI_1630_NY = Date.parse('2026-12-18T21:30:00Z'); // 16:30 in New York (EST)
/** n weekdays ending on 2026-12-18, oldest first */
function weekdays(n: number) {
  const out: string[] = [];
  for (let t = Date.parse('2026-12-18T14:30:00Z'); out.length < n; t -= 86_400_000) { const w = new Date(t).getUTCDay(); if (w !== 0 && w !== 6) out.unshift(new Date(t).toISOString().slice(0, 10)); }
  return out;
}
const ramp = (n: number, from: number, to: number) => Array.from({ length: n }, (_, i) => from + ((to - from) * i) / (n - 1));

function fakeWorld() {
  const w = {
    closes: { SPY: ramp(250, 500, 680), QQQ: ramp(250, 700, 500) } as Record<string, number[]>,
    positions: [] as { symbol: string; qty: string; avg_entry_price: string }[],
    adj: {} as Record<string, number[]>, orders: new Map<string, any>(), sent: [] as any[], refuse: false, yahooCalls: 0,
  };
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
  const fetcher = async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    if (u.host.includes('yahoo')) {
      w.yahooCalls++;
      const sym = decodeURIComponent(u.pathname.split('/').pop()!), c = w.closes[sym], days = weekdays(c.length);
      return json({ chart: { result: [{ timestamp: days.map((d) => Date.parse(`${d}T14:30:00Z`) / 1000), indicators: { quote: [{ close: c }], adjclose: [{ adjclose: w.adj[sym] ?? c }] } }] } });
    }
    if (u.pathname === '/v2/account') return json({ account_number: 'PA0TEST', status: 'ACTIVE', currency: 'USD', cash: '50000', equity: '50000', buying_power: '50000' });
    if (u.pathname === '/v2/positions') return json(w.positions);
    if (u.pathname === '/v2/orders' && init?.method === 'POST') {
      const b = JSON.parse(String(init.body));
      if (w.refuse) return json({ message: 'insufficient buying power' }, 403);
      const o = { id: `o${w.sent.length + 1}`, client_order_id: b.client_order_id, symbol: b.symbol, side: b.side, qty: b.qty, type: b.type, status: 'accepted', filled_qty: '0', filled_avg_price: null, created_at: '' };
      w.sent.push(b); w.orders.set(o.id, o);
      return json(o);
    }
    if (u.pathname === '/v2/orders:by_client_order_id') {
      const o = [...w.orders.values()].find((x) => x.client_order_id === u.searchParams.get('client_order_id'));
      return o ? json(o) : json({ message: 'order not found' }, 404);
    }
    if (u.pathname.startsWith('/v2/orders/')) return json(w.orders.get(u.pathname.split('/').pop()!) ?? {});
    return json({ message: `unexpected ${u.pathname}` }, 500);
  };
  /** Alpaca fills every queued order at `price` and the position follows. */
  const fillAll = (price: number) => {
    for (const o of w.orders.values()) {
      if (o.status !== 'accepted') continue;
      Object.assign(o, { status: 'filled', filled_qty: o.qty, filled_avg_price: String(price) });
      const p = w.positions.find((x) => x.symbol === o.symbol), q = Number(o.qty) * (o.side === 'buy' ? 1 : -1);
      if (p) p.qty = String(Number(p.qty) + q); else w.positions.push({ symbol: o.symbol, qty: String(q), avg_entry_price: String(price) });
    }
  };
  return { w, fetcher, fillAll };
}

describe('the 200-day trend rule', () => {
  test('New York dates and closed bars', () => {
    expect(nyClock(FRI_1630_NY)).toEqual({ date: '2026-12-18', minutes: 16 * 60 + 30 });
    expect(nyClock(Date.parse('2026-07-01T20:00:00Z')).minutes).toBe(16 * 60); // daylight time: UTC-4
    const bars: Daily[] = [{ d: '2026-12-17', c: 1, raw: 1 }, { d: '2026-12-18', c: 2, raw: 2 }];
    expect(closedBars(bars, Date.parse('2026-12-18T20:59:00Z')).map((b) => b.d)).toEqual(['2026-12-17']); // 15:59: today still trading
    expect(closedBars(bars, Date.parse('2026-12-18T21:10:00Z')).map((b) => b.d)).toEqual(['2026-12-17']); // 16:10: wait for the official close
    expect(closedBars(bars, FRI_1630_NY).map((b) => b.d)).toEqual(['2026-12-17', '2026-12-18']);
  });

  test('holds above the average, is out below it, and keeps whatever it has exactly on it', () => {
    const mk = (cs: number[]) => cs.map((c, i) => ({ d: `d${String(i).padStart(3, '0')}`, c, raw: c }));
    expect(trendSignal(mk(ramp(199, 1, 2)))).toBeNull();
    expect(trendSignal(mk(ramp(200, 1, 2)))!.above).toBe(true);
    expect(trendSignal(mk(ramp(200, 2, 1)))!.above).toBe(false);
    expect(trendSignal(mk(new Array(200).fill(5)))!.above).toBeNull();
  });
});

describe('paper trading it on Alpaca', () => {
  beforeEach(() => { openDb(':memory:'); });
  const SLOTS: Sleeve[] = [{ symbol: 'SPY', usd: 10_000 }, { symbol: 'QQQ', usd: 10_000 }];
  const make = (fetcher: any, clock = () => FRI_1630_NY, sleeves = SLOTS, refetchMs = 0) =>
    new EquityTrend(new AlpacaClient('k', 's', fetcher), fetcher, clock, { sleeves, gapMs: 0, refetchMs });

  test('buys the ETF above its average for the next open, sells it when it closes below, and records the result', async () => {
    const { w, fetcher, fillAll } = fakeWorld();
    const t = make(fetcher);
    await t.start({ autoPoll: false });
    expect(t.state).toBe('ready');
    await t.check();
    expect(w.sent).toHaveLength(1); // SPY is above its average, QQQ below and not held
    expect(w.sent[0]).toMatchObject({ symbol: 'SPY', side: 'buy', type: 'market', time_in_force: 'day', qty: String(Math.floor(10_000 / 680)) });
    expect(w.sent[0].client_order_id).toMatch(/^trend-SPY-buy-20261218-1$/);
    await t.check();
    expect(w.sent).toHaveLength(1); // still queued: nothing new
    fillAll(681);
    await t.check();
    expect(t.status().symbols[0].held).toMatchObject({ qty: 14, avg: 681 });
    expect(w.sent).toHaveLength(1);

    w.closes.SPY = [...ramp(249, 500, 700), 560]; // the last close drops under the 200-day average
    await t.check();
    expect(w.sent).toHaveLength(2);
    expect(w.sent[1]).toMatchObject({ symbol: 'SPY', side: 'sell', qty: '14', time_in_force: 'day' });
    fillAll(561);
    await t.check();
    const s = t.status();
    expect(s.symbols[0].held).toBeNull();
    expect(s.realized).toBeCloseTo((561 - 681) * 14, 6);
    expect(s.trades.map((x) => x.side)).toEqual(['sell', 'buy']);
    const audit = getDb().query("SELECT action FROM audit_log WHERE actor='equity-trend' ORDER BY id").all() as { action: string }[];
    expect(audit.map((a) => a.action)).toEqual(['trend_order', 'trend_fill', 'trend_order', 'trend_fill']);
  });

  test('never sells more than the account holds, and leaves crypto mirror orders alone', async () => {
    const { w, fetcher, fillAll } = fakeWorld();
    const t = make(fetcher);
    await t.start({ autoPoll: false });
    await t.check(); fillAll(680); await t.check();
    w.positions[0].qty = '5'; // 9 shares sold outside AXON
    w.closes.SPY = [...ramp(249, 500, 700), 560];
    await t.check();
    expect(w.sent.at(-1)).toMatchObject({ side: 'sell', qty: '5' });
    expect(w.sent.every((o) => !o.client_order_id.startsWith('axon-'))).toBe(true);
  });

  test('a refused order is not retried for a while', async () => {
    const { w, fetcher } = fakeWorld();
    let clock = FRI_1630_NY;
    const t = make(fetcher, () => clock);
    await t.start({ autoPoll: false });
    w.refuse = true;
    await t.check();
    expect(t.lastError?.msg).toContain('insufficient buying power');
    expect(t.status().symbols[0].pending).toBeNull();
    w.refuse = false;
    clock += 60 * 60_000; await t.check();
    expect(w.sent).toHaveLength(0);
    clock += TREND.errorRestMs; await t.check();
    expect(w.sent).toHaveLength(1);
  });

  test('a crash between saving and sending finds the order by its client id instead of sending it twice', async () => {
    const { w, fetcher } = fakeWorld();
    const t = make(fetcher);
    await t.start({ autoPoll: false });
    await t.check();
    // pretend the process died before it learned the order id
    const saved = JSON.parse((getDb().query("SELECT value FROM settings WHERE key='equity_trend'").get() as any).value);
    saved.open.SPY.id = null;
    getDb().query("UPDATE settings SET value=? WHERE key='equity_trend'").run(JSON.stringify(saved));
    const again = make(fetcher);
    await again.start({ autoPoll: false });
    await again.check();
    expect(w.sent).toHaveLength(1);
    expect(again.status().symbols[0].pending).toMatchObject({ side: 'buy' });
  });

  test('trades share classes under Alpaca\'s symbol (BRK-B on Yahoo is BRK.B on Alpaca)', async () => {
    const { w, fetcher, fillAll } = fakeWorld();
    w.closes['BRK-B'] = ramp(250, 400, 500);
    const t = make(fetcher, () => FRI_1630_NY, [{ symbol: 'BRK-B', usd: 2_000 }]);
    await t.start({ autoPoll: false });
    await t.check();
    expect(brokerSymbol('BRK-B')).toBe('BRK.B');
    expect(w.sent[0]).toMatchObject({ symbol: 'BRK.B', side: 'buy', qty: '4' });
    fillAll(500); await t.check();
    w.closes['BRK-B'] = [...ramp(249, 400, 520), 420];
    await t.check();
    expect(w.sent[1]).toMatchObject({ symbol: 'BRK.B', side: 'sell', qty: '4' }); // found the BRK.B position
  });

  test('skips a stock whose single share costs more than its slot', async () => {
    const { w, fetcher } = fakeWorld();
    w.closes.COST = ramp(250, 1500, 2400);
    const t = make(fetcher, () => FRI_1630_NY, [{ symbol: 'COST', usd: 2_000 }]);
    await t.start({ autoPoll: false });
    await t.check();
    expect(w.sent).toHaveLength(0);
    expect(t.status().symbols[0]).toMatchObject({ want: 'hold', tooPricey: true, held: null });
  });

  test('fetches daily bars again only when they are old or a close has come in', async () => {
    const { w, fetcher } = fakeWorld();
    let clock = Date.parse('2026-12-18T19:00:00Z'); // 14:00 in New York, market open
    const t = make(fetcher, () => clock, SLOTS, TREND.refetchMs);
    await t.start({ autoPoll: false });
    await t.check(); expect(w.yahooCalls).toBe(2);
    clock += 30 * 60_000; await t.check(); expect(w.yahooCalls).toBe(2); // 14:30: cached
    clock = FRI_1630_NY; await t.check(); expect(w.yahooCalls).toBe(4); // the close came in
    clock += 60 * 60_000; await t.check(); expect(w.yahooCalls).toBe(4);
    clock += TREND.refetchMs; await t.check(); expect(w.yahooCalls).toBe(6); // old
  });

  test('chart points: the price, and the 200-day average put in the same terms', async () => {
    const { w, fetcher } = fakeWorld();
    const c = ramp(260, 100, 160);
    w.closes.SPY = c;
    w.adj.SPY = c.map((x, i) => x * (0.8 + (0.2 * i) / 259)); // dividends make older adjusted closes lower
    const t = make(fetcher, () => FRI_1630_NY, [{ symbol: 'SPY', usd: 10_000 }]);
    expect(t.chart('SPY')).toBeNull(); // nothing cached yet, and it never fetches on its own
    await t.start({ autoPoll: false });
    await t.check();
    const pts = t.chart('SPY')!;
    expect(pts).toHaveLength(260);
    expect(pts[198].avg).toBeNull();
    const a = w.adj.SPY, sma = a.slice(-200).reduce((x, y) => x + y, 0) / 200;
    expect(pts[259]).toMatchObject({ d: '2026-12-18', close: 160 });
    expect(pts[259].avg!).toBeCloseTo((sma * 160) / a[259], 6);
    expect(t.status().symbols[0].signal!.gap).toBeCloseTo(160 / pts[259].avg! - 1, 9); // the chart agrees with the rule
    expect(t.chart('SPY', 50)).toHaveLength(50);
  });

  test('the default slots: SPY and QQQ at $10k, 30 big stocks at $2k', () => {
    expect(TREND.sleeves.filter((x) => x.usd === 10_000).map((x) => x.symbol)).toEqual(['SPY', 'QQQ']);
    expect(TREND.sleeves.filter((x) => x.usd === 2_000)).toHaveLength(30);
    expect(new Set(TREND.sleeves.map((x) => x.symbol)).size).toBe(32);
  });

  test('with AXON_ALPACA=off (the public demo) it shows the rule and never touches the broker', async () => {
    const { w, fetcher } = fakeWorld();
    const brokerCalls: string[] = [];
    const spy = async (url: string, init?: RequestInit) => { if (!url.includes('yahoo')) brokerCalls.push(url); return fetcher(url, init); };
    const t = EquityTrend.fromEnv({ AXON_ALPACA: 'off', APCA_API_KEY_ID: 'k', APCA_API_SECRET_KEY: 's' }, spy as any, () => FRI_1630_NY, { sleeves: SLOTS, gapMs: 0 });
    await t.start({ autoPoll: false });
    expect(t.state).toBe('watching');
    expect(t.reason).toContain('signals only');
    await t.check();
    expect(w.yahooCalls).toBe(2);
    expect(brokerCalls).toHaveLength(0);
    const st = t.status();
    expect(st.symbols.map((r) => [r.symbol, r.want, r.held, r.pending])).toEqual([['SPY', 'hold', null, null], ['QQQ', 'out', null, null]]);
    expect(st.totals.ruleSaysHold).toBe(1);
    expect(t.chart('SPY')).toHaveLength(250);
    expect(getDb().query("SELECT count(*) AS n FROM settings WHERE key = 'equity_trend'").get()).toEqual({ n: 0 }); // nothing saved
  });

  test('no keys in .env also means signals only; AXON_STOCK_SIGNALS=off or a non-paper endpoint means fully off', async () => {
    const { w, fetcher } = fakeWorld();
    const none = EquityTrend.fromEnv({}, fetcher as any, () => FRI_1630_NY, { sleeves: SLOTS, gapMs: 0 });
    await none.start({ autoPoll: false });
    expect(none.state).toBe('watching');
    for (const env of [{ AXON_ALPACA: 'off', AXON_STOCK_SIGNALS: 'off' }, { APCA_API_KEY_ID: 'k', APCA_API_SECRET_KEY: 's', APCA_API_BASE_URL: 'https://api.alpaca.markets' }]) {
      const t = EquityTrend.fromEnv(env, fetcher as any, () => FRI_1630_NY, { sleeves: SLOTS, gapMs: 0 });
      await t.start({ autoPoll: false });
      await t.check();
      expect(['off', 'refused']).toContain(t.state);
    }
    expect(w.yahooCalls).toBe(0);
    expect(w.sent).toHaveLength(0);
  });
});
