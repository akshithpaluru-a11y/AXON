// adaptive-v1 bet sizing: moves after every trade, bounded, and can only shrink what the risk gate allows.
import { beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { openDb, getDb } from '../server/core/db';
import { evaluateRisk, DEFAULT_POLICY, type OrderIntent, type RiskState } from '../server/trading/risk';
import { adaptAfterTrade, sizeMultiplier, seedSizesFromHistory, ADAPTIVE_RULES } from '../server/trading/adaptive';

const NOW = 1_800_000_000_000;
const book = { instrumentId: 'coinbase:BTC-USD', valid: true, ts: NOW - 200,
  bids: Array.from({ length: 20 }, (_, i) => ({ p: +(99.99 - i * 0.01).toFixed(2), s: 500 })),
  asks: Array.from({ length: 20 }, (_, i) => ({ p: +(100.01 + i * 0.01).toFixed(2), s: 500 })) };
const intent: OrderIntent = { clientOrderId: 'ax-1', instrumentId: 'coinbase:BTC-USD', asset: 'BTC', side: 'buy', purpose: 'entry',
  refPrice: 100, stop: 98, target: 106, strategyId: 'trend_pullback', createdAt: NOW - 1000, mode: 'paper' };
const state = (o: Partial<RiskState> = {}): RiskState => ({
  now: NOW, killed: false, mode: 'paper', equity: 100_000, peakEquity: 100_000, dayStartEquity: 100_000,
  positions: [], workingOrders: 0, ordersLastHour: 0, seenClientOrderIds: new Set(), lastExitAt: new Map(),
  strategyApproved: true, venueLive: true, book: book as any, correlations: {}, feeRate: 0.0025, ...o,
});

beforeAll(() => { openDb(':memory:'); });
beforeEach(() => { getDb().run(`DELETE FROM settings WHERE key='adaptive_size'`); getDb().run('DELETE FROM positions'); });

describe('bet size after each trade', () => {
  test('a loss shrinks it, a win grows it back, never above normal', () => {
    expect(sizeMultiplier('trend_pullback')).toBe(1);
    expect(adaptAfterTrade('trend_pullback@1.0.0', -50)).toEqual({ before: 1, after: 0.75 });
    expect(adaptAfterTrade('trend_pullback', -50).after).toBeCloseTo(0.5625, 9);
    expect(adaptAfterTrade('trend_pullback', 80).after).toBeCloseTo(0.703125, 9);
    for (let i = 0; i < 5; i++) adaptAfterTrade('trend_pullback', 10);
    expect(sizeMultiplier('trend_pullback')).toBe(ADAPTIVE_RULES.max);
  });
  test('a long losing streak bottoms out at the floor instead of zero', () => {
    for (let i = 0; i < 20; i++) adaptAfterTrade('breakout_volume', -10);
    expect(sizeMultiplier('breakout_volume')).toBe(ADAPTIVE_RULES.min);
  });
  test('strategies are tracked separately', () => {
    adaptAfterTrade('trend_pullback', -10);
    expect(sizeMultiplier('mean_reversion_bb')).toBe(1);
  });
  test('first run replays closed trades from history, then leaves existing sizes alone', () => {
    const ins = getDb().query(`INSERT INTO positions (id, strategy, realized_pnl, closed_at, status, mode) VALUES (?,?,?,?,?,?)`);
    ins.run('a', 'trend_pullback@1.0.0', -10, 1, 'closed', 'paper');
    ins.run('b', 'trend_pullback@1.0.0', -10, 2, 'closed', 'paper');
    ins.run('c', 'breakout_volume@1.0.0', 5, 3, 'closed', 'paper');
    seedSizesFromHistory();
    expect(sizeMultiplier('trend_pullback')).toBeCloseTo(0.5625, 9);
    expect(sizeMultiplier('breakout_volume')).toBe(1);
    adaptAfterTrade('breakout_volume', -1);
    expect(seedSizesFromHistory()).toBeNull();
    expect(sizeMultiplier('breakout_volume')).toBe(0.75);
  });
});

describe('risk gate with an adaptive size', () => {
  const base = evaluateRisk(intent, state(), DEFAULT_POLICY);
  test('scales the final position size down', () => {
    const d = evaluateRisk(intent, state({ sizeMult: 0.5 }), DEFAULT_POLICY);
    expect(d.approved).toBe(true);
    expect(d.qty).toBeCloseTo(base.qty * 0.5, 9);
    expect(d.checks.find((c) => c.name === 'adaptive_size')?.detail).toContain('50%');
  });
  test('can never size above what the policy allows', () => {
    const d = evaluateRisk(intent, state({ sizeMult: 3 }), DEFAULT_POLICY);
    expect(d.qty).toBeCloseTo(base.qty, 9);
  });
  test('without a multiplier the gate behaves exactly as before', () => {
    expect(base.checks.some((c) => c.name === 'adaptive_size')).toBe(false);
    expect(base.qty).toBeCloseTo(150, 9);
  });
});
