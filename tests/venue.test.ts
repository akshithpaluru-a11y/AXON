// AXON's paper account trades perpetual futures by default (exec-config.ts, AXON_VENUE): futures fees everywhere,
// funding on open positions instead of a borrow fee, and shadow results at futures costs decide promotion and
// retirement. A trading strategy whose shadow record since approval clearly loses is retired (DEMOTION_RULES).
import { beforeAll, describe, expect, test } from 'bun:test';
import { EXEC, VENUE_FEES } from '../server/trading/exec-config';
import { DEFAULT_BT } from '../server/trading/backtest';
import { openDb, getDb, j } from '../server/core/db';
import { paper, PAPER_CONFIG, type Position } from '../server/trading/paper';
import { demotionStatus, DEMOTION_RULES } from '../server/trading/shadow';
import { perpHistory } from '../server/adapters/krakenfut';
import { perpFor } from '../server/core/registry';

const H = 3_600_000, DAY = 86_400_000;
beforeAll(() => { openDb(':memory:'); });

describe('venue', () => {
  test('futures by default: the paper engine and the backtester use futures fees, and nothing pays borrow', () => {
    expect(EXEC.venue).toBe('futures');
    expect(EXEC.funding).toBe(true);
    expect(PAPER_CONFIG.makerFee).toBe(VENUE_FEES.futures.makerFee);
    expect(PAPER_CONFIG.takerFee).toBe(VENUE_FEES.futures.takerFee);
    expect(DEFAULT_BT.makerFeeRate).toBe(VENUE_FEES.futures.makerFee);
    expect(DEFAULT_BT.feeRate).toBe(VENUE_FEES.futures.takerFee);
    expect(EXEC.borrowFeePer4h).toBe(0);
  });
});

describe('funding on open paper positions', () => {
  const pos = (side: 'long' | 'short', openedAgo: number, asset = 'BTC'): Position => ({
    id: 'x', instrument: `coinbase:${asset}-USD`, asset, side, qty: 2, entry_price: 50_000, opened_at: Date.now() - openedAgo, stop: 0, take_profit: 0,
    time_stop_at: 0, strategy: 's@1', agent: 'a', fees: 0, status: 'open', mfe: 0, mae: 0, entry_order_id: 'o',
  });
  test('a positive rate is paid by longs and received by shorts, once per hour boundary held', () => {
    const id = perpFor('BTC')!.id;
    perpHistory.set(id, [{ t: Date.now() - 10 * H, oi: 0, funding: 0.0001, mark: 0, basis: 0 }]);
    const long = pos('long', 3 * H), short = pos('short', 3 * H);
    const cl = paper.accruedCarry(long), cs = paper.accruedCarry(short);
    const hours = Math.floor(Date.now() / H) - Math.floor(long.opened_at / H); // 3, give or take a boundary crossed mid-test
    expect(hours).toBeGreaterThanOrEqual(3);
    expect(cl).toBeCloseTo(hours * 0.0001 * 100_000, 6); // rate x entry notional ($100k) per hour
    expect(cs).toBeCloseTo(-cl, 6);
    perpHistory.delete(id);
  });
  test('a coin with no funding data is charged nothing', () => {
    expect(paper.accruedCarry(pos('long', 3 * H, 'SHA'))).toBe(0);
  });
});

describe('retiring a trading strategy on its shadow record', () => {
  const ins = (id: string, strategy: string, spot: number, fut = spot, ts = Date.now() - H) =>
    getDb().query("INSERT INTO shadow_trades (id, ts, strategy_id, stage, status, ret, ret_fut) VALUES (?,?,?,'paper','closed',?,?)").run(id, ts, strategy, spot, fut);

  test('clearly losing shadow trades since approval retire it', () => {
    for (let k = 0; k < DEMOTION_RULES.minTrades; k++) ins(`d${k}`, 'loser', k % 5 === 0 ? 0.01 : -0.006); // PF 0.03 / 0.072 ≈ 0.42
    const d = demotionStatus([{ id: 'loser', stage: 'paper', approved_at: Date.now() - DAY }])[0];
    expect(d.demote).toBe(true);
    expect(d.reason).toContain(`${DEMOTION_RULES.minTrades} shadow trades`);
  });

  test('too few trades, a record from before approval, or a winning history test keep it trading', () => {
    for (let k = 0; k < DEMOTION_RULES.minTrades - 1; k++) ins(`f${k}`, 'few', -0.006);
    expect(demotionStatus([{ id: 'few', stage: 'paper', approved_at: 0 }])[0].demote).toBe(false);
    expect(demotionStatus([{ id: 'loser', stage: 'paper', approved_at: Date.now() }])[0].demote).toBe(false);
    for (const c of ['a', 'b', 'c']) getDb().query('INSERT INTO backtests (id, ts, strategy_id, instrument, kind, result) VALUES (?,?,?,?,?,?)')
      .run(`w${c}`, Date.now(), 'history_wins', c, 'walkforward', j({ oos: { trades: 20, grossProfit: 300, grossLoss: 200 } }));
    for (let k = 0; k < 20; k++) ins(`h${k}`, 'history_wins', -0.006);
    expect(demotionStatus([{ id: 'history_wins', stage: 'paper', approved_at: 0 }])[0].demote).toBe(false);
    expect(demotionStatus([{ id: 'loser', stage: 'research', approved_at: 0 }])).toEqual([]); // only trading strategies
  });

  test('the futures result is the one that counts', () => {
    // loses at spot fees (avg -0.1%, PF 0.5), wins at futures fees (avg +0.1%, PF 2)
    for (let k = 0; k < 20; k++) ins(`v${k}`, 'fee_sensitive', k % 2 ? -0.004 : 0.002, k % 2 ? -0.002 : 0.004);
    const d = demotionStatus([{ id: 'fee_sensitive', stage: 'paper', approved_at: 0 }])[0];
    expect(d.shadow.avgRet).toBeCloseTo(0.001, 12);
    expect(d.demote).toBe(false);
  });
});
