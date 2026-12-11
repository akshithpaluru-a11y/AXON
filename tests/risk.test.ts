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
  test('the spread limit widens with a wide stop, never past the ceiling, and not at all by default', () => {
    const pol = { ...DEFAULT_POLICY, maxSpreadStopFrac: 0.05, maxSpreadBpsCeiling: 50 };
    const wide = intent({ stop: 96, target: 112 }); // 4% stop: limit 5% of 400 bps = 20 bps
    const b18 = { book: book(99.91, 100.09) as any }; // 18 bps
    expect(failed(evaluateRisk(wide, state(b18), DEFAULT_POLICY))).toContain('spread');
    expect(failed(evaluateRisk(wide, state(b18), pol))).not.toContain('spread');
    expect(failed(evaluateRisk(intent(), state(b18), pol))).toContain('spread'); // 2% stop: 10 bps < 12, so 12 holds
    const huge = intent({ stop: 70, target: 200 }); // 30% stop would allow 150 bps; the ceiling holds it at 50
    expect(failed(evaluateRisk(huge, state({ book: book(99.7, 100.3) as any }), pol))).toContain('spread'); // 60 bps
  });
  test('an order too big for the book shrinks to fit when enough is left, and is refused when not', () => {
    const thin = { book: book(99.99, 100.01, 5) as any }; // ~$10k within 50 bps a side; normal size is $15k
    expect(failed(evaluateRisk(intent(), state(thin), DEFAULT_POLICY))).toContain('book_participation'); // default: never shrink
    const d = evaluateRisk(intent(), state(thin), { ...DEFAULT_POLICY, maxBookParticipation: 0.25, minBookFitFrac: 0.1 });
    expect(d.approved).toBe(true);
    expect(d.checks.find((c) => c.name === 'book_fit')?.pass).toBe(true);
    expect(d.notional).toBeLessThan(0.25 * 10_010 + 1); // 25% of the asks it takes
    expect(d.qty).toBeLessThan(150);
    const tooThin = evaluateRisk(intent(), state(thin), { ...DEFAULT_POLICY, maxBookParticipation: 0.25, minBookFitFrac: 0.5 });
    expect(failed(tooThin)).toContain('book_participation');
    expect(tooThin.checks.some((c) => c.name === 'book_fit')).toBe(false);
  });
  test('gate is a pure function: same inputs, same decision', () => {
    const a = evaluateRisk(intent(), state(), DEFAULT_POLICY), b = evaluateRisk(intent(), state(), DEFAULT_POLICY);
    expect(a).toEqual(b);
  });
});

describe('operator trades', () => {
  const wide = intent({ stop: 90, clientOrderId: 'op-1', strategyId: 'manual@1' }); // stop 10 below a 100 entry
  test('the operator may risk more than the policy default, up to the daily loss limit and the position cap', () => {
    expect(evaluateRisk(wide, state(), DEFAULT_POLICY).qty).toBeCloseTo((100_000 * DEFAULT_POLICY.riskPerTradePct) / 10, 6); // 50
    expect(evaluateRisk(wide, state({ operator: true, operatorRiskPct: 0.01 }), DEFAULT_POLICY).qty).toBeCloseTo(100, 6);
    const big = evaluateRisk(wide, state({ operator: true, operatorRiskPct: 0.5 }), DEFAULT_POLICY);
    expect(big.approved).toBe(true);
    expect(big.qty).toBeCloseTo((100_000 * DEFAULT_POLICY.maxPositionPct) / 100, 6); // position cap binds: 150
    expect(big.checks.find((c) => c.name === 'operator_size')?.value).toBe(DEFAULT_POLICY.maxDailyLossPct);
  });
  test('the re-entry cooldown applies to strategies, not to an operator resizing a trade', () => {
    const justExited = new Map([['coinbase:BTC-USD', NOW - 60_000]]);
    expect(failed(evaluateRisk(wide, state({ lastExitAt: justExited }), DEFAULT_POLICY))).toContain('cooldown');
    expect(failed(evaluateRisk(wide, state({ lastExitAt: justExited, operator: true }), DEFAULT_POLICY))).not.toContain('cooldown');
  });
});
