// The list of what the bot is in and the prices it acts on (server/trading/picks.ts), used by COPY and scripts/picks.ts.
import { describe, expect, test } from 'bun:test';
import { picksList, type PicksInput } from '../server/trading/picks';

const row = (symbol: string, x: Record<string, unknown> = {}) => ({
  symbol, kind: 'stock', usd: 2000, signal: { date: '2026-12-24', close: 99, raw: 110, sma: 90, gap: 0.1, above: true }, want: 'hold', tooPricey: false,
  held: { qty: 10, avg: 100, since: 1 }, value: 1100, unrealized: 100, pending: null, realized: 0, holdOnly: null, ...x });
const trend = (symbols: unknown[]) => ({ state: 'ready', buysPaused: false, symbols }) as unknown as PicksInput['trend'];
const pos = (x: Record<string, unknown> = {}) => ({ id: 'p1', instrument: 'coinbase:BTC-USD', asset: 'BTC', side: 'long', qty: 2, entry_price: 100, opened_at: 5, stop: 90, take_profit: 160,
  time_stop_at: 9, strategy: 'manual@1', agent: 'operator', fees: 0, status: 'open', mfe: 0, mae: 0, entry_order_id: 'o', meta: {}, ...x }) as any;
const input = (x: Partial<PicksInput> = {}): PicksInput => ({ now: 10, trend: trend([]), chart: () => null, positions: [], working: [], price: () => 120, ...x });

describe('the list of what the bot is in', () => {
  test('a held stock: what it paid, the line that sells it in today\'s prices, and where that line was a week ago', () => {
    const s = picksList(input({ trend: trend([row('AAPL')]), chart: () => [97, 98, 99, 99.5, 99.8, 100].map((avg) => ({ avg })) })).stocks[0];
    expect(s).toMatchObject({ symbol: 'AAPL', name: 'Apple', doing: 'holding', entry: 100, qty: 10, last: 110, lineWeekAgo: 97, room: 0.1, pnl: 100, pnlPct: 0.1 });
    expect(s.line!).toBeCloseTo((90 * 110) / 99, 9); // the average is in dividend-adjusted prices, the list in real ones
  });

  test('only stocks it is in or trading are listed: changes first, then the most room above the line', () => {
    const sig = (gap: number, above = true) => ({ date: 'd', close: 1, raw: 1, sma: 1, gap, above });
    const l = picksList(input({ trend: trend([
      row('KO', { signal: sig(0.02) }), row('GE', { signal: sig(0.3) }), row('NVDA', { want: 'out', held: null, unrealized: null }),
      row('XOM', { signal: sig(-0.01, false), want: 'out' }), // closed below the line; its sell goes out with the next check
      row('V', { signal: sig(0.01), held: null, unrealized: null, pending: { side: 'buy', qty: 6, since: 1 } }),
      row('MA', { signal: sig(-0.02, false), want: 'out', pending: { side: 'sell', qty: 3, since: 1 } }),
      row('PG', { held: null, unrealized: null }), // the rule likes it, but nothing is held or ordered
    ]) })).stocks;
    expect(l.map((s) => [s.symbol, s.doing])).toEqual([['V', 'buying'], ['XOM', 'selling'], ['MA', 'selling'], ['GE', 'holding'], ['KO', 'holding']]);
    expect(l[0]).toMatchObject({ qty: 6, entry: null, pnl: null, pnlPct: null });
  });

  test('a stock with no reading or too little history is still listed, without made-up prices', () => {
    const s = picksList(input({ trend: trend([row('AAPL', { signal: null, want: null, unrealized: null })]), chart: () => [{ avg: 1 }] })).stocks[0];
    expect(s).toMatchObject({ doing: 'holding', entry: 100, last: null, line: null, lineWeekAgo: null, room: null, pnl: null, pnlPct: null });
  });

  test('a coin trade shows the stop in force, not the one it started with', () => {
    const target = { orderId: 't', kind: 'target', positionId: 'p1', instrument: 'coinbase:BTC-USD', side: 'sell', price: 160 } as any;
    expect(picksList(input({ positions: [pos()] })).coins[0]).toMatchObject({ stop: 90, stopStart: 90, locked: -20, targetResting: false, pnl: 40, manual: true });
    expect(picksList(input({ positions: [pos({ meta: { lockStop: 110 } })], working: [target] })).coins[0]).toMatchObject({ stop: 110, stopStart: 90, locked: 20, targetResting: true });
  });

  test('a short counts the other way round, and a coin with no price shows no result', () => {
    const short = pos({ side: 'short', agent: 'A07-execution', stop: 130, take_profit: 70, meta: { lockStop: null } });
    const c = picksList(input({ positions: [short], price: () => 80 })).coins[0];
    expect(c).toMatchObject({ side: 'short', manual: false, stop: 130, locked: -60, pnl: 40 });
    expect(c.pnlPct!).toBeCloseTo(0.2, 9);
    expect(picksList(input({ positions: [short], price: () => null })).coins[0]).toMatchObject({ now: null, pnl: null, pnlPct: null });
  });

  test('limit orders still waiting to get in are listed apart from the targets', () => {
    const entry = { orderId: 'e1', kind: 'entry', instrument: 'coinbase:ETH-USD', side: 'sell', price: 50, expiresAt: 99, req: { intent: { asset: 'ETH', stop: 55, target: 40 } } } as any;
    const l = picksList(input({ working: [entry, { orderId: 't', kind: 'target', positionId: 'x', instrument: 'i', side: 'sell', price: 1 } as any] }));
    expect(l.waiting).toEqual([{ id: 'e1', coin: 'ETH', side: 'short', limit: 50, now: 120, stop: 55, target: 40, expiresAt: 99 }]);
    expect(l.coins).toHaveLength(0);
  });
});
