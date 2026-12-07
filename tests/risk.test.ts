// Deterministic risk gate: every rejection path fails closed; the kill switch blocks entries but not exits.
import { describe, expect, test } from 'bun:test';
import { evaluateRisk, DEFAULT_POLICY, type OrderIntent, type RiskState } from '../server/trading/risk';

const NOW = 1_800_000_000_000;
const book = (bid = 99.99, ask = 100.01, size = 500, ts = NOW - 200) => ({
  instrumentId: 'coinbase:BTC-USD', valid: true, ts,
  bids: Array.from({ length: 20 }, (_, i) => ({ p: +(bid - i * 0.01).toFixed(2), s: size })),
  asks: Array.from({ length: 20 }, (_, i) => ({ p: +(ask + i * 0.01).toFixed(2), s: size })),
});
const intent = (o: Partial<OrderIntent> = {}): OrderIntent => ({
  clientOrderId: 'ax-1', instrumentId: 'coinbase:BTC-USD', asset: 'BTC', side: 'buy', purpose: 'entry',
  refPrice: 100, stop: 98, target: 106, strategyId: 'trend_pullback', createdAt: NOW - 1000, mode: 'paper', ...o,
});
const state = (o: Partial<RiskState> = {}): RiskState => ({
  now: NOW, killed: false, mode: 'paper', equity: 100_000, peakEquity: 100_000, dayStartEquity: 100_000,
  positions: [], workingOrders: 0, ordersLastHour: 0, seenClientOrderIds: new Set(), lastExitAt: new Map(),
  strategyApproved: true, venueLive: true, book: book() as any, correlations: {}, feeRate: 0.0025, ...o,
});
const failed = (d: ReturnType<typeof evaluateRisk>) => d.checks.filter((c) => !c.pass).map((c) => c.name);

describe('risk gate', () => {
  test('a clean intent is approved and sized by risk-per-trade then capped by max position', () => {
    const d = evaluateRisk(intent(), state(), DEFAULT_POLICY);
    expect(failed(d)).toEqual([]);
    expect(d.approved).toBe(true);
    // byRisk = 100000*0.005/2 = 250 units ($25k) > cap 15% ($15k) -> 150 units
    expect(d.qty).toBeCloseTo(150, 9);
  });
  const cases: [string, Partial<OrderIntent>, Partial<RiskState>][] = [
    ['kill_switch', {}, { killed: true }],
    ['mode', {}, { mode: 'live' as any }],
    ['duplicate', {}, { seenClientOrderIds: new Set(['ax-1']) }],
    ['venue_health', {}, { venueLive: false }],
    ['book_valid', {}, { book: { ...book(), valid: false, reason: 'checksum mismatch' } as any }],
    ['data_freshness', {}, { book: book(99.99, 100.01, 50, NOW - 60_000) as any }],
    ['strategy_approved', {}, { strategyApproved: false }],
    ['signal_ttl', { createdAt: NOW - 10 * 60_000 }, {}],
    ['max_drawdown', {}, { equity: 90_000, dayStartEquity: 90_000 }],
    ['daily_loss', {}, { equity: 97_000, dayStartEquity: 100_000 }],
    ['open_positions', {}, { positions: Array.from({ length: 5 }, (_, i) => ({ asset: `A${i}`, instrumentId: `c:A${i}`, notional: 1 })) }],
    ['order_rate', {}, { ordersLastHour: 10 }],
    ['cooldown', {}, { lastExitAt: new Map([['coinbase:BTC-USD', NOW - 60_000]]) }],
    ['stop_defined', { stop: undefined }, {}],
    ['spread', {}, { book: book(99.5, 100.5) as any }],
    ['cost_vs_target', { target: 100.2 }, {}],
    ['book_participation', {}, { book: book(99.99, 100.01, 0.5) as any }],
  ];
  for (const [name, i, s] of cases) {
    test(`rejects on ${name}`, () => {
      const d = evaluateRisk(intent(i), state(s), DEFAULT_POLICY);
      expect(d.approved).toBe(false);
      expect(failed(d)).toContain(name);
    });
  }
  test('missing book fails closed (no book = no order)', () => {
    const d = evaluateRisk(intent(), state({ book: null }), DEFAULT_POLICY);
    expect(d.approved).toBe(false);
    expect(failed(d)).toEqual(expect.arrayContaining(['book_valid', 'data_freshness']));
  });
  test('kill switch still allows risk-reducing exits', () => {
    const d = evaluateRisk(intent({ purpose: 'exit', side: 'sell', clientOrderId: 'ax-exit' }), state({ killed: true }), DEFAULT_POLICY);
    expect(d.approved).toBe(true);
  });
  test('gate is a pure function: same inputs, same decision', () => {
    const a = evaluateRisk(intent(), state(), DEFAULT_POLICY), b = evaluateRisk(intent(), state(), DEFAULT_POLICY);
    expect(a).toEqual(b);
  });
});
