// Fixes to the 200-day trend runner (server/broker/equity-trend.ts): stock splits, the dollar-weighted "just holding"
// benchmark, closed P&L that outlives the 200-row trade list, the kill switch, and retrying a failed start.
// Fake Yahoo and fake Alpaca paper API, in-memory database, no network.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { openDb, getDb, getSetting, setSetting } from '../server/core/db';
import { AlpacaClient } from '../server/broker/alpaca';
import { EquityTrend, type Sleeve } from '../server/broker/equity-trend';

/** 16:30 in New York (EST) on a date, as ms */
const at1630 = (d: string) => Date.parse(`${d}T21:30:00Z`);
/** n weekdays ending on `end`, oldest first */
function weekdays(n: number, end: string) {
  const out: string[] = [];
  for (let t = Date.parse(`${end}T14:30:00Z`); out.length < n; t -= 86_400_000) { const w = new Date(t).getUTCDay(); if (w !== 0 && w !== 6) out.unshift(new Date(t).toISOString().slice(0, 10)); }
  return out;
}
const ramp = (n: number, from: number, to: number) => Array.from({ length: n }, (_, i) => from + ((to - from) * i) / (n - 1));

function fakeWorld() {
  const w = {
    end: '2026-12-18',
    closes: {} as Record<string, number[]>,
    opens: {} as Record<string, Record<string, number>>, // by date; a symbol without any gets no opens at all
    /** Yahoo split events: date (New York) and the ratio as numerator:denominator */
    splits: {} as Record<string, { date: string; numerator: number; denominator: number }[]>,
    positions: [] as { symbol: string; qty: string; avg_entry_price: string }[],
    orders: new Map<string, any>(), sent: [] as any[], cancels: [] as string[], yahooUrls: [] as string[],
    accountFails: 0, accountStatus: 0, accountCalls: 0,
  };
  const json = (b: unknown, status = 200) => new Response(b === null ? '' : JSON.stringify(b), { status });
  const fetcher = async (url: string, init?: RequestInit) => {
    const u = new URL(url), method = init?.method ?? 'GET';
    if (u.host.includes('yahoo')) {
      w.yahooUrls.push(url);
      const sym = decodeURIComponent(u.pathname.split('/').pop()!), c = w.closes[sym], days = weekdays(c.length, w.end);
      const ev = Object.fromEntries((w.splits[sym] ?? []).map((x) => { const ts = Date.parse(`${x.date}T14:30:00Z`) / 1000; return [String(ts), { date: ts, numerator: x.numerator, denominator: x.denominator, splitRatio: `${x.numerator}:${x.denominator}` }]; }));
      return json({ chart: { result: [{ timestamp: days.map((d) => Date.parse(`${d}T14:30:00Z`) / 1000), events: { splits: ev }, indicators: { quote: [{ close: c, ...(w.opens[sym] ? { open: c.map((_, i) => w.opens[sym][days[i]] ?? null) } : {}) }], adjclose: [{ adjclose: c }] } }] } });
    }
    if (u.pathname === '/v2/account') {
      w.accountCalls++;
      if (w.accountStatus) return json({ message: 'request is not authorized' }, w.accountStatus);
      if (w.accountFails > 0) { w.accountFails--; throw new TypeError('Unable to connect. Is the computer able to access the url?'); }
      return json({ account_number: 'PA0TEST', status: 'ACTIVE', currency: 'USD', cash: '50000', equity: '50000', buying_power: '50000' });
    }
    if (u.pathname === '/v2/positions') return json(w.positions);
    if (u.pathname === '/v2/orders' && method === 'POST') {
      const b = JSON.parse(String(init!.body));
      const o = { id: `o${w.sent.length + 1}`, client_order_id: b.client_order_id, symbol: b.symbol, side: b.side, qty: b.qty, type: b.type, status: 'accepted', filled_qty: '0', filled_avg_price: null, created_at: '' };
      w.sent.push(b); w.orders.set(o.id, o);
      return json(o);
    }
    if (u.pathname === '/v2/orders:by_client_order_id') {
      const o = [...w.orders.values()].find((x) => x.client_order_id === u.searchParams.get('client_order_id'));
      return o ? json(o) : json({ message: 'order not found' }, 404);
    }
    if (u.pathname.startsWith('/v2/orders/')) {
      const o = w.orders.get(u.pathname.split('/').pop()!);
      if (!o) return json({ message: 'order not found' }, 404);
      if (method === 'DELETE') {
        if (o.status !== 'accepted') return json({ message: 'order is not cancelable' }, 422);
        w.cancels.push(o.id); o.status = 'canceled';
        return json(null, 204);
      }
      return json(o);
    }
    return json({ message: `unexpected ${u.pathname}` }, 500);
  };
  /** Alpaca fills every queued order at `price` (at time `when`, if given) and the position follows. */
  const fillAll = (price: number, when?: string) => {
    for (const o of w.orders.values()) {
      if (o.status !== 'accepted') continue;
      Object.assign(o, { status: 'filled', filled_qty: o.qty, filled_avg_price: String(price), ...(when ? { updated_at: when } : {}) });
      const p = w.positions.find((x) => x.symbol === o.symbol), q = Number(o.qty) * (o.side === 'buy' ? 1 : -1);
      if (p) p.qty = String(Number(p.qty) + q); else w.positions.push({ symbol: o.symbol, qty: String(q), avg_entry_price: String(price) });
    }
    w.positions = w.positions.filter((p) => Number(p.qty) !== 0);
  };
  return { w, fetcher, fillAll };
}

const runners: EquityTrend[] = [];
const make = (fetcher: any, clock: () => number, sleeves: Sleeve[], opts: { retryMs?: number; retryMaxMs?: number } = {}) => {
  const t = new EquityTrend(new AlpacaClient('k', 's', fetcher), fetcher, clock, { sleeves, gapMs: 0, refetchMs: 0, ...opts });
  runners.push(t);
  return t;
};
const saved = () => getSetting<any>('equity_trend', {});

beforeEach(() => { openDb(':memory:'); });
afterEach(() => { for (const t of runners.splice(0)) t.stop(); });

describe('stock splits', () => {
  test('a 10-for-1 split scales the holding once, and the sell covers every share', async () => {
    const { w, fetcher, fillAll } = fakeWorld();
    let clock = at1630('2026-12-18');
    w.closes.AAA = ramp(250, 500, 680);
    const t = make(fetcher, () => clock, [{ symbol: 'AAA', usd: 10_000 }]);
    await t.start({ autoPoll: false });
    await t.check();
    expect(w.yahooUrls[0]).toContain('events=split');
    expect(w.sent[0]).toMatchObject({ symbol: 'AAA', side: 'buy', qty: '14' });
    fillAll(681);
    await t.check();
    expect(t.status().symbols[0].held).toMatchObject({ qty: 14, avg: 681 });

    // AAA splits 10-for-1 on Tuesday the 22nd: Alpaca now holds 140 shares and Yahoo restates every close
    w.end = '2026-12-23'; clock = at1630('2026-12-23');
    w.closes.AAA = ramp(253, 500, 690).map((x) => x / 10);
    w.splits.AAA = [{ date: '2026-12-22', numerator: 10, denominator: 1 }];
    w.positions[0].qty = '140';
    await t.check();
    await t.check(); // a second pass must not apply it again
    const r = t.status().symbols[0];
    expect(r.held!.qty).toBe(140);
    expect(r.held!.avg).toBeCloseTo(68.1, 9);
    expect(r.value!).toBeCloseTo(140 * 69, 6);
    expect(r.unrealized!).toBeCloseTo((69 - 68.1) * 140, 6);
    expect(saved().splitsApplied).toEqual({ AAA: ['2026-12-22'] });
    // the benchmark reads the restated close for its start date, so it is not -90%
    const restated1218 = w.closes.AAA[w.closes.AAA.length - 4];
    expect(r.holdOnly!.ret).toBeCloseTo(69 / restated1218 - 1, 9);
    expect(saved().base.AAA.raw).toBeCloseTo(restated1218, 9);

    w.closes.AAA = [...ramp(252, 50, 70), 56]; // closes below its average
    await t.check();
    expect(w.sent[1]).toMatchObject({ symbol: 'AAA', side: 'sell', qty: '140' });
    fillAll(56);
    await t.check();
    const s = t.status();
    expect(s.symbols[0].held).toBeNull();
    expect(s.realized).toBeCloseTo((56 - 68.1) * 140, 6);
    expect(w.positions).toHaveLength(0); // nothing orphaned at the broker
    const acts = (getDb().query("SELECT action FROM audit_log WHERE actor='equity-trend' AND action='trend_split'").all() as any[]);
    expect(acts).toHaveLength(1);
  });

  test('a fill settled late is matched to the split by its fill date, not the check time', async () => {
    const { w, fetcher, fillAll } = fakeWorld();
    let clock = at1630('2026-12-18');
    w.closes.AAA = ramp(250, 500, 680);
    const t = make(fetcher, () => clock, [{ symbol: 'AAA', usd: 10_000 }]);
    await t.start({ autoPoll: false });
    await t.check();
    fillAll(681, '2026-12-21T14:30:05Z'); // filled at Monday's open; AXON was off until Wednesday
    w.end = '2026-12-23'; clock = at1630('2026-12-23');
    w.closes.AAA = ramp(253, 500, 690).map((x) => x / 10);
    w.splits.AAA = [{ date: '2026-12-22', numerator: 10, denominator: 1 }];
    w.positions[0].qty = '140';
    await t.check();
    expect(t.status().symbols[0].held).toMatchObject({ qty: 140, since: Date.parse('2026-12-21T14:30:05Z') });

    // bought on the split day itself (already at the new price): nothing to scale
    const b = fakeWorld();
    let clock2 = at1630('2026-12-21');
    b.w.end = '2026-12-21'; b.w.closes.BBB = ramp(250, 50, 68);
    const t2 = make(b.fetcher, () => clock2, [{ symbol: 'BBB', usd: 10_000 }]);
    await t2.start({ autoPoll: false });
    await t2.check();
    b.fillAll(68.1, '2026-12-22T14:30:05Z');
    b.w.end = '2026-12-22'; clock2 = at1630('2026-12-22');
    b.w.closes.BBB = ramp(251, 50, 69);
    b.w.splits.BBB = [{ date: '2026-12-22', numerator: 10, denominator: 1 }];
    await t2.check();
    expect(t2.status().symbols[0].held).toMatchObject({ qty: 147, avg: 68.1 });
  });
});

describe('the "just holding" benchmark', () => {
  test('is weighted by slot dollars: $10k at +10% and $2k at -10% is +6.67%, read from the restated closes', async () => {
    const { w, fetcher } = fakeWorld();
    w.closes.AAA = [...ramp(248, 80, 95), 100, 110];
    w.closes.BBB = [...ramp(248, 120, 101), 100, 90];
    // saved before a 10-for-1 split in AAA: its stored first close is in the old terms
    setSetting('equity_trend', { base: { AAA: { date: '2026-12-17', raw: 1000 }, BBB: { date: '2026-12-17', raw: 100 } } });
    const t = make(fetcher, () => at1630('2026-12-18'), [{ symbol: 'AAA', usd: 10_000 }, { symbol: 'BBB', usd: 2_000 }]);
    await t.start({ autoPoll: false });
    await t.check();
    const s = t.status();
    expect(s.symbols[0].holdOnly!.ret).toBeCloseTo(0.1, 9); // 110 against the restated 100, not the stored 1000
    expect(s.symbols[1].holdOnly!.ret).toBeCloseTo(-0.1, 9);
    expect(s.totals.holdOnly!).toBeCloseTo((10_000 * 0.1 + 2_000 * -0.1) / 12_000, 9);
    expect(s.totals.holdOnly!).toBeCloseTo(0.0667, 4);
    expect(saved().base.AAA.raw).toBe(100); // the stored fallback follows the restated close
  });

  test('starts at the first open after the start, not at the close before it that nobody could buy', async () => {
    const { w, fetcher } = fakeWorld();
    let clock = at1630('2026-12-18');
    w.closes.AAA = ramp(250, 80, 100);
    w.opens.AAA = { '2026-12-18': 97 };
    const t = make(fetcher, () => clock, [{ symbol: 'AAA', usd: 10_000 }]);
    await t.start({ autoPoll: false });
    await t.check();
    expect(t.status().symbols[0].holdOnly).toBeNull(); // Friday's close: nothing could have been bought yet
    expect(t.status().totals.holdOnly).toBeNull();

    w.end = '2026-12-21'; w.closes.AAA = [...ramp(250, 80, 100), 104]; w.opens.AAA['2026-12-21'] = 103;
    clock = Date.parse('2026-12-21T16:00:00Z'); // Monday 11:00 in New York: the open is known, the last close is still Friday's
    await t.check();
    expect(t.status().symbols[0].holdOnly).toBeNull();

    clock = at1630('2026-12-21');
    await t.check();
    expect(t.status().symbols[0].holdOnly).toEqual({ since: '2026-12-21', ret: 104 / 103 - 1 }); // not the +4% from Friday's close
    expect(saved().base.AAA).toEqual({ date: '2026-12-18', raw: 100, open: 103, openDate: '2026-12-21' });

    // two years on the fetched bars no longer reach back that far: the stored open takes over
    w.end = '2029-01-05'; w.closes.AAA = ramp(250, 150, 206); w.opens.AAA = {};
    clock = at1630('2029-01-05');
    await t.check();
    expect(t.status().symbols[0].holdOnly).toEqual({ since: '2026-12-21', ret: 206 / 103 - 1 });
  });
});

describe('closed P&L', () => {
  test('keeps every fill after the trade list drops old ones (250 round trips)', async () => {
    const { w, fetcher, fillAll } = fakeWorld();
    const up = ramp(200, 500, 680), down = [...ramp(199, 500, 700), 560];
    w.closes.SPY = up;
    const t = make(fetcher, () => at1630('2026-12-18'), [{ symbol: 'SPY', usd: 10_000 }]);
    await t.start({ autoPoll: false });
    await t.check(); // buy 14
    let want = 0;
    for (let i = 0; i < 250; i++) {
      const buy = 600 + (i % 7), sell = 590 + (i % 11);
      fillAll(buy);
      w.closes.SPY = down; await t.check(); // records the buy, sends the sell
      fillAll(sell);
      w.closes.SPY = up; await t.check(); // records the sell, sends the next buy
      want += (sell - buy) * 14;
    }
    const s = t.status();
    expect(saved().trades).toHaveLength(200);
    const listSum = (saved().trades as any[]).reduce((a, x) => a + (x.pnl ?? 0), 0);
    expect(Math.abs(listSum - want)).toBeGreaterThan(1); // the old way would have lost the first 150 trips
    expect(s.realized).toBeCloseTo(want, 6);
    expect(s.totals.realized).toBeCloseTo(want, 6);
    expect(s.symbols[0].realized).toBeCloseTo(want, 6);
  });

  test('state saved before the running sums starts them from its trade list', async () => {
    setSetting('equity_trend', { trades: [
      { symbol: 'SPY', side: 'buy', qty: 1, price: 100, ts: 1, signalDate: 'x', pnl: null },
      { symbol: 'SPY', side: 'sell', qty: 1, price: 110, ts: 2, signalDate: 'x', pnl: 10 },
      { symbol: 'QQQ', side: 'sell', qty: 1, price: 90, ts: 3, signalDate: 'x', pnl: -4 },
    ] });
    const t = new EquityTrend(null, (() => { throw new Error('no network'); }) as any, () => at1630('2026-12-18'), { sleeves: [{ symbol: 'SPY', usd: 10_000 }, { symbol: 'QQQ', usd: 10_000 }] });
    const s = t.status();
    expect(s.realized).toBe(6);
    expect(s.symbols.map((r) => r.realized)).toEqual([10, -4]);
  });
});

describe('kill switch', () => {
  test('blocks buys, cancels a queued buy, still sells, and says so', async () => {
    const { w, fetcher, fillAll } = fakeWorld();
    w.closes.SPY = ramp(250, 500, 680); // above: the rule says hold
    w.closes.QQQ = ramp(250, 500, 680);
    setSetting('kill_switch', true);
    const t = make(fetcher, () => at1630('2026-12-18'), [{ symbol: 'SPY', usd: 10_000 }]);
    await t.start({ autoPoll: false });
    await t.check();
    expect(w.sent).toHaveLength(0); // nothing held, hold signal, kill switch on: no buy
    let s = t.status();
    expect(s.buysPaused).toBe(true);
    expect(s.reason).toContain('buys paused by the kill switch');
    expect(s.state).toBe('ready');

    setSetting('kill_switch', false);
    await t.check();
    expect(w.sent).toHaveLength(1); // released: the buy goes
    expect(t.status().reason).not.toContain('kill switch');

    setSetting('kill_switch', true); // switched on while the buy waits for the open
    await t.check();
    expect(w.cancels).toEqual(['o1']);
    expect(t.status().symbols[0].pending).toBeNull();
    await t.check();
    expect(w.sent).toHaveLength(1);

    // sells still run with the switch on
    setSetting('kill_switch', false);
    await t.check(); fillAll(681); await t.check();
    expect(t.status().symbols[0].held).toMatchObject({ qty: 14 });
    setSetting('kill_switch', true);
    w.closes.SPY = [...ramp(249, 500, 700), 560];
    await t.check();
    expect(w.sent.at(-1)).toMatchObject({ side: 'sell', qty: '14' });
  });
});

describe('a failed start', () => {
  test('is tried again with backoff until it connects, with one poll timer', async () => {
    const { w, fetcher } = fakeWorld();
    w.accountFails = 2;
    w.closes.SPY = ramp(250, 500, 680);
    const realSetInterval = globalThis.setInterval;
    let intervals = 0;
    (globalThis as any).setInterval = (...a: any[]) => { intervals++; return (realSetInterval as any)(...a); };
    try {
      const t = make(fetcher, () => at1630('2026-12-18'), [{ symbol: 'SPY', usd: 10_000 }], { retryMs: 5, retryMaxMs: 40 });
      let ready = 0;
      t.onReady = () => { ready++; };
      await t.start();
      expect(t.state).toBe('error');
      expect(ready).toBe(0);
      expect(t.reason).toContain('trying again');
      await Promise.all([t.start(), t.start()]); // overlapping starts share one attempt
      for (let i = 0; i < 100 && t.state !== 'ready'; i++) await Bun.sleep(5);
      expect(t.state).toBe('ready');
      await Bun.sleep(30);
      expect(w.accountCalls).toBe(3);
      expect(intervals).toBe(1);
      await t.start(); // a later start while running adds nothing
      expect(intervals).toBe(1);
      expect(w.sent).toHaveLength(1); // the retry ran its own first check
      expect(ready).toBe(1); // told once, so the startup line can turn from fail to ok
    } finally { (globalThis as any).setInterval = realSetInterval; }
  });

  test('bad keys (401) are not retried', async () => {
    const { w, fetcher } = fakeWorld();
    w.accountStatus = 401;
    const t = make(fetcher, () => at1630('2026-12-18'), [{ symbol: 'SPY', usd: 10_000 }], { retryMs: 5 });
    await t.start({ autoPoll: false });
    await Bun.sleep(40);
    expect(t.state).toBe('error');
    expect(t.reason).not.toContain('trying again');
    expect(w.accountCalls).toBe(1);
  });

  test('stop() cancels a pending retry', async () => {
    const { w, fetcher } = fakeWorld();
    w.accountFails = 99;
    const t = make(fetcher, () => at1630('2026-12-18'), [{ symbol: 'SPY', usd: 10_000 }], { retryMs: 10 });
    await t.start({ autoPoll: false });
    t.stop();
    await Bun.sleep(40);
    expect(w.accountCalls).toBe(1);
  });
});
