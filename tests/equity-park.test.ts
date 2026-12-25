// Idle slot money in a T-bill fund (server/broker/equity-trend.ts, parkIdle) against a fake Yahoo and a fake Alpaca paper API.
import { beforeEach, describe, expect, test } from 'bun:test';
import { openDb, setSetting } from '../server/core/db';
import { AlpacaClient } from '../server/broker/alpaca';
import { EquityTrend, TREND, type Park } from '../server/broker/equity-trend';

const FRI = Date.parse('2026-12-18T21:30:00Z'), DAY = 86_400_000; // 16:30 in New York
const ramp = (n: number, from: number, to: number) => Array.from({ length: n }, (_, i) => from + ((to - from) * i) / (n - 1));
const PARK: Park = { symbol: 'BOXX', rateSymbol: '^IRX', minRate: 1, minMoveUsd: 700, reserveUsd: 1_000 };

/** Two $10k slots, SPY above its line and QQQ below, an account with `cash`, and Alpaca filling at the prices in `px`. */
function world() {
  const w = {
    now: FRI, cash: 50_000, px: { SPY: 680, QQQ: 500, BOXX: 100 } as Record<string, number>, rate: 4.3, refuse: '' as string,
    closes: { SPY: ramp(250, 500, 680), QQQ: ramp(250, 700, 500) } as Record<string, number[]>,
    held: new Map<string, number>(), orders: new Map<string, any>(), sent: [] as any[],
  };
  const json = (b: unknown, status = 200) => new Response(JSON.stringify(b), { status });
  const days = (n: number) => { const out: string[] = []; for (let t = w.now - 7 * 3_600_000; out.length < n; t -= DAY) { const d = new Date(t).getUTCDay(); if (d !== 0 && d !== 6) out.unshift(new Date(t).toISOString().slice(0, 10)); } return out; };
  const fetcher = async (url: string, init?: RequestInit) => {
    const u = new URL(url);
    if (u.host.includes('yahoo')) {
      const sym = decodeURIComponent(u.pathname.split('/').pop()!), c = w.closes[sym] ?? (sym === '^IRX' ? [w.rate, w.rate] : [w.px[sym], w.px[sym]]);
      return json({ chart: { result: [{ timestamp: days(c.length).map((d) => Date.parse(`${d}T14:30:00Z`) / 1000), indicators: { quote: [{ close: c }], adjclose: [{ adjclose: c }] } }] } });
    }
    if (u.pathname === '/v2/account') return json({ account_number: 'PA0TEST', status: 'ACTIVE', currency: 'USD', cash: String(w.cash), equity: '50000', buying_power: '50000' });
    if (u.pathname === '/v2/positions') return json([...w.held].map(([symbol, qty]) => ({ symbol, qty: String(qty), avg_entry_price: '1' })));
    if (u.pathname === '/v2/orders' && init?.method === 'POST') {
      const b = JSON.parse(String(init.body));
      if (w.refuse === b.symbol) return json({ message: 'refused' }, 403);
      const o = { id: `o${w.sent.length + 1}`, ...b, status: 'accepted', filled_qty: '0', filled_avg_price: null, created_at: '' };
      w.sent.push(b); w.orders.set(o.id, o); return json(o);
    }
    if (u.pathname === '/v2/orders:by_client_order_id') { const o = [...w.orders.values()].find((x) => x.client_order_id === u.searchParams.get('client_order_id')); return o ? json(o) : json({ message: 'order not found' }, 404); }
    if (u.pathname.startsWith('/v2/orders/')) {
      const o = w.orders.get(u.pathname.split('/').pop()!);
      if (init?.method === 'DELETE') { o.status = 'canceled'; return new Response(null, { status: 204 }); }
      return json(o ?? {});
    }
    return json({ message: `unexpected ${u.pathname}` }, 500);
  };
  const open = () => { for (const o of w.orders.values()) if (o.status === 'accepted') { // the next open: every queued order fills
    const q = Number(o.qty), dir = o.side === 'buy' ? 1 : -1; Object.assign(o, { status: 'filled', filled_qty: o.qty, filled_avg_price: String(w.px[o.symbol]) });
    w.held.set(o.symbol, (w.held.get(o.symbol) ?? 0) + dir * q); w.cash -= dir * q * w.px[o.symbol]; } };
  const t = new EquityTrend(new AlpacaClient('k', 's', fetcher as any), fetcher as any, () => w.now, { sleeves: [{ symbol: 'SPY', usd: 10_000 }, { symbol: 'QQQ', usd: 10_000 }], park: PARK, gapMs: 0, refetchMs: 0 });
  const fund = () => w.sent.filter((x) => x.symbol === 'BOXX');
  /** the next weekday, after its close */
  const nextDay = () => { do w.now += DAY; while ([0, 6].includes(new Date(w.now).getUTCDay())); };
  return { w, t, open, fund, nextDay, start: async () => { await t.start({ autoPoll: false }); await t.check(); } };
}

describe('idle slot money', () => {
  beforeEach(() => { openDb(':memory:'); });

  test('goes into the fund: the empty slot and the change left in the other one, once per close', async () => {
    const { w, t, open, fund, start } = world();
    await start();
    // SPY: 14 shares at 680 = 9,520 queued. Idle: 20,000 - 9,520 = 10,480 = 104 shares at 100.
    expect(fund()).toHaveLength(1);
    expect(fund()[0]).toMatchObject({ symbol: 'BOXX', side: 'buy', qty: '104', type: 'market', time_in_force: 'day' });
    open(); await t.check(); await t.check();
    expect(fund()).toHaveLength(1);
    const p = t.status().park!;
    expect(p.held).toMatchObject({ qty: 104, avg: 100 }); expect(p.idle).toBeCloseTo(10_480, 6); expect(p.rate).toBe(4.3);
    w.px.BOXX = 101; await t.check();
    expect(t.status().park!.unrealized).toBeCloseTo(104, 6);
    expect(t.status().totals.unrealized).toBeCloseTo(104, 6); // SPY is where it was bought
  });

  test('is sold for the same open that a stock is bought', async () => {
    const { w, t, open, fund, nextDay, start } = world();
    await start(); open(); await t.check();
    nextDay(); w.closes.QQQ = [...ramp(249, 700, 500), 800]; w.px.QQQ = 800; // back above its line
    await t.check();
    expect(w.sent.at(-2)).toMatchObject({ symbol: 'QQQ', side: 'buy', qty: '12' });
    // idle: 20,000 - 9,520 - 9,600 = 880, the fund holds 10,400
    expect(fund().at(-1)).toMatchObject({ side: 'sell', qty: '96' });
    open(); await t.check();
    expect(t.status().park!.held).toMatchObject({ qty: 8 });
    expect(w.cash).toBeGreaterThan(0);
  });

  test('leaves small gaps alone', async () => {
    const { t, w, open, fund, nextDay, start } = world();
    await start(); open(); await t.check();
    nextDay(); w.px.BOXX = 105; await t.check(); // the fund is now worth 520 more than the idle money
    expect(fund()).toHaveLength(1);
  });

  test('never takes the last of the account\'s cash, and sells at once if the cash has gone below zero', async () => {
    const { w, t, open, fund, start } = world();
    w.cash = 15_000; await start();
    // 15,000 - 9,520 promised to SPY - 1,000 kept back = 4,480
    expect(fund()[0]).toMatchObject({ side: 'buy', qty: '44' });
    open(); await t.check();
    w.cash = -500; await t.check(); // the crypto mirror spent it; same close, so an ordinary move would have to wait
    // has 4,400: keeps -500 + 4,400 - 1,000 = 2,900
    expect(fund().at(-1)).toMatchObject({ side: 'sell', qty: '15' });
  });

  test('comes out when T-bills pay 1% or less, and stays out', async () => {
    const { w, t, open, fund, nextDay, start } = world();
    await start(); open(); await t.check();
    nextDay(); w.rate = 0.8; await t.check();
    expect(fund().at(-1)).toMatchObject({ side: 'sell', qty: '104' });
    open(); await t.check(); nextDay(); await t.check();
    expect(t.status().park!.held).toBeNull();
    expect(fund()).toHaveLength(2);
  });

  test('does nothing while the T-bill rate cannot be read', async () => {
    const { w, t, open, fund, nextDay, start } = world();
    await start(); open(); await t.check();
    nextDay(); w.closes['^IRX'] = [0, 0]; await t.check(); // Yahoo's blank or zero rows are not a rate of zero
    expect(fund()).toHaveLength(1);
    expect(t.status().park!.held).toMatchObject({ qty: 104 });
  });

  test('the kill switch blocks buying it and cancels a queued buy; a refusal does not stop the stocks', async () => {
    const a = world(); await a.start();
    setSetting('kill_switch', true); await a.t.check();
    expect([...a.w.orders.values()].filter((o) => o.status === 'canceled').map((o) => o.symbol).sort()).toEqual(['BOXX', 'SPY']);
    a.nextDay(); await a.t.check();
    expect(a.fund()).toHaveLength(1);
    setSetting('kill_switch', false);
    openDb(':memory:');
    const b = world(); b.w.refuse = 'BOXX'; await b.start(); await b.t.check();
    expect(b.w.sent.map((x) => x.symbol)).toEqual(['SPY']);
    expect(b.t.status().lastError?.msg).toContain('BOXX');
    b.open(); await b.t.check();
    expect(b.t.status().symbols[0].held).toMatchObject({ qty: 14 });
  });

  test('sells only what the account still holds', async () => {
    const { w, t, open, fund, nextDay, start } = world();
    await start(); open(); await t.check();
    w.held.set('BOXX', 40); w.rate = 0.5; nextDay(); await t.check();
    expect(fund().at(-1)).toMatchObject({ side: 'sell', qty: '40' });
  });

  test('is on for the real slots, off when a test gives its own, and never shown without a broker', () => {
    expect(TREND.park.symbol).toBe('BOXX');
    expect(TREND.park.minMoveUsd).toBe(Math.round(TREND.sleeves.reduce((s, x) => s + x.usd, 0) / 30));
    expect(new EquityTrend(null, undefined, undefined, { watch: true }).status().park).toBeNull();
    expect(new EquityTrend(new AlpacaClient('k', 's'), undefined, undefined, { sleeves: [{ symbol: 'SPY', usd: 1 }] }).status().park).toBeNull();
  });
});
