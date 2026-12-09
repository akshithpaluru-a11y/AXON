// Stops never sit closer than STOP_COST_MULT round-trip costs, and the risk gate caps same-side bets on coins that move
// together. Both came out of the Dec 8 review: fees were about 1R per trade, and four correlated longs stopped out together.
import { describe, expect, test } from 'bun:test';
import { applyCostFloor, STRATEGIES, type StrategySignal } from '../server/trading/strategies';
import { ROUND_TRIP_COST, STOP_COST_MULT, EXEC, VENUE_FEES } from '../server/trading/exec-config';
import { evaluateRisk, DEFAULT_POLICY, type OrderIntent, type RiskState } from '../server/trading/risk';

const sig = (o: Partial<StrategySignal> = {}): StrategySignal => ({
  direction: 'long', ref: 100, stop: 99.5, target: 101, maxBars: 18, rationale: 'test', evidence: [], barTime: 0, ...o,
});

describe('cost floor on stops', () => {
  test('the default floor is 4 round-trip costs, and a round trip costs maker + taker + slippage both ways', () => {
    expect(STOP_COST_MULT).toBe(4);
    expect(EXEC.venue).toBe('futures'); // the default venue
    expect(ROUND_TRIP_COST).toBeCloseTo(0.0002 + 0.0005 + 0.0006, 12); // so no stop sits closer than 0.52%
    const spot = VENUE_FEES.spot;
    expect(spot.makerFee + spot.takerFee + 0.0006).toBeCloseTo(0.0046, 12); // spot would put it at 1.84%
  });

  test('a tight long stop widens to the floor; the target and time stop stretch by the same factor', () => {
    const s = applyCostFloor(sig(), 4, 0.005)!; // floor 2% of 100 = 2.0 vs a 0.5 stop: factor 4
    expect(s.stop).toBeCloseTo(98, 9);
    expect(s.target).toBeCloseTo(104, 9); // reward 1 × 4: reward:risk stays 2
    expect(s.maxBars).toBe(72);
    expect(s.evidence.at(-1)!.fact).toContain('stop widened 4.0x');
  });

  test('a short is the mirror image', () => {
    const s = applyCostFloor(sig({ direction: 'short', stop: 100.5, target: 99 }), 4, 0.005)!;
    expect(s.stop).toBeCloseTo(102, 9);
    expect(s.target).toBeCloseTo(96, 9);
  });

  test('the time stop stretches at most 4x however tight the stop was', () => {
    const s = applyCostFloor(sig({ stop: 99.9, target: 100.2 }), 4, 0.005)!; // factor 20
    expect(s.stop).toBeCloseTo(98, 9);
    expect(s.target).toBeCloseTo(104, 9);
    expect(s.maxBars).toBe(72);
  });

  test('a stop already wider than the floor, no signal, or a zero multiplier pass through untouched', () => {
    const wide = sig({ stop: 97, target: 106 });
    expect(applyCostFloor(wide, 4, 0.005)).toBe(wide);
    expect(applyCostFloor(null, 4, 0.005)).toBeNull();
    const tight = sig();
    expect(applyCostFloor(tight, 0, 0.005)).toBe(tight);
  });

  test('a short whose stretched target would fall to zero or below is dropped', () => {
    expect(applyCostFloor(sig({ direction: 'short', ref: 1, stop: 1.0001, target: 0.9 }), 4, 0.005)).toBeNull();
  });

  test('every registered strategy emits stops at least the floor away (live, shadow and research share evaluate)', () => {
    const bars = Array.from({ length: 700 }, (_, i) => {
      const c = 100 + 6 * Math.sin(i / 11) + 3 * Math.sin(i / 3.1) + (i % 50 === 0 ? 4 : 0);
      return { t: i * 300_000, o: c - 0.1, h: c + 0.3, l: c - 0.3, c, v: 100 + ((i * 37) % 11) * 40 + (i % 50 === 0 ? 2000 : 0), complete: true };
    });
    let n = 0;
    for (const s of STRATEGIES) {
      for (let i = s.minBars + 1; i <= bars.length; i++) {
        const x = s.evaluate(bars.slice(Math.max(0, i - 300), i), s.defaults);
        if (!x) continue;
        n++;
        const dist = x.direction === 'short' ? x.stop - x.ref : x.ref - x.stop;
        expect(dist).toBeGreaterThanOrEqual(STOP_COST_MULT * ROUND_TRIP_COST * x.ref * (1 - 1e-9));
      }
    }
    expect(n).toBeGreaterThan(0);
  });
});

const NOW = 1_800_000_000_000;
const book = {
  instrumentId: 'coinbase:SOL-USD', valid: true, ts: NOW - 200,
  bids: Array.from({ length: 20 }, (_, i) => ({ p: +(99.99 - i * 0.01).toFixed(2), s: 500 })),
  asks: Array.from({ length: 20 }, (_, i) => ({ p: +(100.01 + i * 0.01).toFixed(2), s: 500 })),
};
const intent = (o: Partial<OrderIntent> = {}): OrderIntent => ({
  clientOrderId: 'ax-1', instrumentId: 'coinbase:SOL-USD', asset: 'SOL', side: 'buy', purpose: 'entry',
  refPrice: 100, stop: 98, target: 106, strategyId: 'breakout_volume', createdAt: NOW - 1000, mode: 'paper', ...o,
});
const held = (asset: string, short = false) => ({ asset, instrumentId: `coinbase:${asset}-USD`, notional: 5_000, short });
const state = (o: Partial<RiskState> = {}): RiskState => ({
  now: NOW, killed: false, mode: 'paper', equity: 100_000, peakEquity: 100_000, dayStartEquity: 100_000,
  positions: [], workingOrders: 0, ordersLastHour: 0, seenClientOrderIds: new Set(), lastExitAt: new Map(),
  strategyApproved: true, venueLive: true, book: book as any, correlations: { XRP: 0.9, ADA: 0.9, AVAX: 0.9 }, feeRate: 0.0025, ...o,
});
const check = (d: ReturnType<typeof evaluateRisk>) => d.checks.find((c) => c.name === 'correlated_same_side')!;

describe('correlated same-side limit', () => {
  test('two correlated longs already open or resting block a third long', () => {
    const d = evaluateRisk(intent(), state({ positions: [held('XRP'), held('ADA')] }), DEFAULT_POLICY);
    expect(check(d).pass).toBe(false);
    expect(d.approved).toBe(false);
  });

  test('one correlated long leaves room for a second', () => {
    expect(check(evaluateRisk(intent(), state({ positions: [held('XRP')] }), DEFAULT_POLICY)).pass).toBe(true);
  });

  test('opposite-side and uncorrelated positions do not count', () => {
    const d = evaluateRisk(intent(), state({ positions: [held('XRP', true), held('ADA', true), held('BTC'), held('ETH')], correlations: { XRP: 0.9, ADA: 0.9, BTC: 0.2, ETH: 0.5 } }), DEFAULT_POLICY);
    expect(check(d).pass).toBe(true);
  });

  test('a short is limited against correlated shorts the same way', () => {
    const d = evaluateRisk(intent({ side: 'sell', stop: 102, target: 94 }), state({ positions: [held('XRP', true), held('ADA', true)] }), DEFAULT_POLICY);
    expect(check(d).pass).toBe(false);
  });
});
