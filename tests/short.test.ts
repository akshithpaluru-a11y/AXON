// Paper shorts: the risk gate mirrors its checks for a sell entry, the backtester simulates shorts the same way,
// and the paper engine books a short end to end (sell into the bids, buy back from the asks, borrow fee, cash).
import { beforeAll, describe, expect, test } from 'bun:test';
import { evaluateRisk, DEFAULT_POLICY, type OrderIntent, type RiskState } from '../server/trading/risk';
import { backtest, type BtConfig } from '../server/trading/backtest';
import type { StrategyDef, StrategySignal } from '../server/trading/strategies';
import { STRATEGIES } from '../server/trading/strategies';
import { borrowFee, EXEC } from '../server/trading/exec-config';
import type { Candle } from '../shared/types';
import { openDb, getDb } from '../server/core/db';
import { paper, PAPER_CONFIG, type EntryRequest } from '../server/trading/paper';
import { hub } from '../server/market/hub';
import { health } from '../server/market/health';

// ---------- risk gate ----------
const NOW = 1_800_000_000_000;
const book = (bid = 99.99, ask = 100.01, size = 500, ts = NOW - 200) => ({
  instrumentId: 'coinbase:BTC-USD', valid: true, ts,
  bids: Array.from({ length: 20 }, (_, i) => ({ p: +(bid - i * 0.01).toFixed(2), s: size })),
  asks: Array.from({ length: 20 }, (_, i) => ({ p: +(ask + i * 0.01).toFixed(2), s: size })),
});
const shortIntent = (o: Partial<OrderIntent> = {}): OrderIntent => ({
  clientOrderId: 'ax-s1', instrumentId: 'coinbase:BTC-USD', asset: 'BTC', side: 'sell', purpose: 'entry',
  refPrice: 100, stop: 102, target: 94, strategyId: 'trend_pullback_short', createdAt: NOW - 1000, mode: 'paper', ...o,
});
const state = (o: Partial<RiskState> = {}): RiskState => ({
  now: NOW, killed: false, mode: 'paper', equity: 100_000, peakEquity: 100_000, dayStartEquity: 100_000,
  positions: [], workingOrders: 0, ordersLastHour: 0, seenClientOrderIds: new Set(), lastExitAt: new Map(),
  strategyApproved: true, venueLive: true, book: book() as any, correlations: {}, feeRate: 0.0025, borrowFeeRate: 0.0002, ...o,
});
const failed = (d: ReturnType<typeof evaluateRisk>) => d.checks.filter((c) => !c.pass).map((c) => c.name);

describe('risk gate: short entries', () => {
  test('a clean short (stop above, target below) is approved and sized like a long', () => {
    const d = evaluateRisk(shortIntent(), state(), DEFAULT_POLICY);
    expect(failed(d)).toEqual([]);
    expect(d.checks.find((c) => c.name === 'short_allowed')?.pass).toBe(true);
    expect(d.qty).toBeCloseTo(150, 9); // byRisk 250 units > 15% cap -> 150
    expect(d.estFillPrice).toBeLessThan(100); // sells into the bids
  });
  test('a short whose stop is below the entry has no valid stop', () => {
    expect(failed(evaluateRisk(shortIntent({ stop: 98 }), state(), DEFAULT_POLICY))).toContain('stop_defined');
  });
  test('a short whose target is above the entry fails the cost check', () => {
    expect(failed(evaluateRisk(shortIntent({ target: 103 }), state(), DEFAULT_POLICY))).toContain('cost_vs_target');
  });
  test('allowShort = 0 blocks short entries but not longs', () => {
    const p = { ...DEFAULT_POLICY, allowShort: 0 };
    expect(failed(evaluateRisk(shortIntent(), state(), p))).toEqual(['short_allowed']);
    expect(failed(evaluateRisk(shortIntent({ side: 'buy', stop: 98, target: 106 }), state(), p))).toEqual([]);
  });
  test('a post-only short limit must rest above the best bid', () => {
    const ok = evaluateRisk(shortIntent({ orderType: 'limit', limitPrice: 100.01, refPrice: 100.01 }), state(), DEFAULT_POLICY);
    expect(failed(ok)).toEqual([]);
    const crosses = evaluateRisk(shortIntent({ orderType: 'limit', limitPrice: 99.98, refPrice: 99.98 }), state(), DEFAULT_POLICY);
    expect(failed(crosses)).toContain('limit_price');
  });
});

// ---------- strategies ----------
describe('short strategies', () => {
  test('four short strategies exist, each with its stop above and target below on a signal', () => {
    const shorts = STRATEGIES.filter((s) => s.direction === 'short' && s.tf === '5m'); // 15m/1h variants reuse these rules
    expect(shorts.map((s) => s.id).sort()).toEqual(['breakdown_volume', 'failed_breakout', 'mean_reversion_bb_short', 'trend_pullback_short']);
    // a sharp volume breakdown after a quiet range
    const bars: Candle[] = Array.from({ length: 80 }, (_, i) => ({ t: i * 300_000, o: 100, h: 100.3, l: 99.7, c: 100, v: 10 }));
    bars[79] = { t: 79 * 300_000, o: 100, h: 100.05, l: 98, c: 98.1, v: 60 };
    const sig = STRATEGIES.find((s) => s.id === 'breakdown_volume')!.evaluate(bars, STRATEGIES.find((s) => s.id === 'breakdown_volume')!.defaults);
    expect(sig?.direction).toBe('short');
    expect(sig!.stop).toBeGreaterThan(sig!.ref);
    expect(sig!.target).toBeLessThan(sig!.ref);
  });
});

// ---------- backtester ----------
const cfg: BtConfig = { feeRate: 0, slippageBps: 0, riskPct: 0.01, maxPositionPct: 1, startEquity: 10_000 };
const flat = (n: number, p = 100): Candle[] => Array.from({ length: n }, (_, i) => ({ t: i * 300_000, o: p, h: p + 0.5, l: p - 0.5, c: p, v: 1 }));
const shortOnce = (at: number, stop: number, target: number): StrategyDef => ({
  id: 't', version: '0', name: 't', tf: '5m', description: '', regimes: [], direction: 'short', defaults: {}, grid: {}, minBars: 1,
  evaluate: (w): StrategySignal | null => (w[w.length - 1].t === at * 300_000
    ? { direction: 'short', ref: w[w.length - 1].c, stop, target, maxBars: 50, rationale: '', evidence: [], barTime: w[w.length - 1].t } : null),
});

describe('backtest: shorts', () => {
  test('a short that falls to its target makes money (minus the modelled borrow fee)', () => {
    const bars = flat(12); bars[7] = { t: 7 * 300_000, o: 100, h: 100.2, l: 94, c: 95, v: 1 };
    const r = backtest(bars, shortOnce(5, 105, 95), {}, cfg);
    const t = r.trades[0];
    expect(t.side).toBe('short');
    expect(t.entry).toBe(100);
    expect(t.qty).toBeCloseTo(20, 9); // 1% of 10k / $5 stop distance
    expect(t.reason).toBe('target');
    const borrow = borrowFee(100 * 20, 300_000);
    expect(t.pnl).toBeCloseTo((100 - 95) * 20 - borrow, 9);
    expect(r.metrics.netReturn).toBeCloseTo(t.pnl / 10_000, 9);
  });
  test('a short that rallies to its stop loses', () => {
    const bars = flat(12); bars[7] = { t: 7 * 300_000, o: 100, h: 106, l: 99.8, c: 105.5, v: 1 };
    const t = backtest(bars, shortOnce(5, 105, 95), {}, cfg).trades[0];
    expect(t.reason).toBe('stop');
    expect(t.exit).toBe(105);
    expect(t.pnl).toBeLessThanOrEqual(-100); // the full 1% risk, plus the borrow fee when the venue is spot
  });
  test('a gap up through the stop fills at the worse open', () => {
    const bars = flat(12); bars[7] = { t: 7 * 300_000, o: 108, h: 109, l: 107, c: 108, v: 1 };
    const t = backtest(bars, shortOnce(5, 105, 95), {}, cfg).trades[0];
    expect(t.reason).toBe('stop_gap');
    expect(t.exit).toBe(108);
  });
  test('limit style: a short limit fills only when a later bar trades above it', () => {
    const lim: BtConfig = { ...cfg, orderStyle: 'limit', makerFeeRate: 0, limitTtlBars: 1 };
    const quiet = flat(12); for (let i = 6; i < 12; i++) quiet[i] = { ...quiet[i], h: 100 }; // touches, never trades through
    expect(backtest(quiet, shortOnce(5, 105, 95), {}, lim).trades).toHaveLength(0);
    const r = backtest(flat(12), shortOnce(5, 105, 95), {}, lim); // bar 6 high 100.5 > 100
    expect(r.trades[0]?.entry).toBe(100);
  });
});

// ---------- paper engine ----------
const FEE = PAPER_CONFIG.takerFee;
const START = PAPER_CONFIG.startingCash;
function setBook(id: string, bid: number, ask: number, size = 100, levels = 20, ts = Date.now()) {
  hub.onBook({
    instrumentId: id, valid: true, ts,
    bids: Array.from({ length: levels }, (_, i) => ({ p: +(bid - i * 0.01).toFixed(2), s: size })),
    asks: Array.from({ length: levels }, (_, i) => ({ p: +(ask + i * 0.01).toFixed(2), s: size })),
  });
}
let n = 0;
const req = (id: string, o: Partial<OrderIntent> = {}): EntryRequest => ({
  intent: { clientOrderId: `ax-short-${++n}`, instrumentId: id, asset: id.split(':')[1].split('-')[0], side: 'sell', purpose: 'entry', refPrice: 100, stop: 102, target: 94, strategyId: 'trend_pullback_short@1.0.0', createdAt: Date.now(), mode: 'paper', ...o },
  agent: 'test', confidence: 0.6, rationale: 'short test', evidence: [], invalidation: 'price >= 102', timeStopAt: Date.now() + 3600_000, strategyApproved: true, correlations: {},
});
const posOf = (orderId: string) => getDb().query('SELECT * FROM positions WHERE entry_order_id=?').get(orderId) as any;
async function untilClosed(orderId: string, tries = 8) {
  for (let i = 0; i < tries; i++) {
    paper.monitor();
    await Bun.sleep(PAPER_CONFIG.latencyMs + 80);
    if (posOf(orderId).status === 'closed') return posOf(orderId);
  }
  return posOf(orderId);
}

describe('paper engine: a short end to end', () => {
  beforeAll(() => {
    openDb(':memory:');
    paper.init();
    const h = health('coinbase'); h.up(); h.message();
    setInterval(() => h.message(), 200);
  });

  test('short entry sells into the bids, opens a short position and credits the sale proceeds', async () => {
    const id = 'coinbase:SHA-USD';
    setBook(id, 99.99, 100.01);
    const { orderId, decision } = await paper.submitEntry(req(id));
    expect(decision.approved).toBe(true);
    const o = paper.order(orderId) as any;
    expect(o.side).toBe('sell');
    expect(o.filled_qty).toBeCloseTo(150, 9);
    expect(o.avg_price).toBeCloseTo((100 * 99.99 + 50 * 99.98) / 150, 9);
    const p = posOf(orderId);
    expect(p.side).toBe('short');
    expect(paper.cash).toBeCloseTo(START + o.avg_price * 150 - o.fees, 6);
    // equity counts the short as a liability at the ask: start minus fees, spread and the first borrow period
    const e = paper.equity();
    expect(e.equity).toBeLessThan(START);
    expect(e.equity).toBeGreaterThan(START - 100);
  });

  test('price falls to the target: the short is covered from the asks at a profit, borrow fee included', async () => {
    const id = 'coinbase:SHA-USD';
    const entry = getDb().query("SELECT * FROM orders WHERE instrument=? AND intent='entry'").get(id) as any;
    setBook(id, 93.48, 93.5);
    const p = await untilClosed(entry.id);
    expect(p.status).toBe('closed');
    expect(p.exit_reason).toBe('target');
    const exitOrder = paper.order(p.exit_order_id) as any;
    expect(exitOrder.side).toBe('buy');
    expect(p.exit_price).toBeCloseTo((100 * 93.5 + 50 * 93.51) / 150, 9);
    const exitFee = p.exit_price * 150 * FEE;
    const borrow = borrowFee(entry.avg_price * 150, p.closed_at - p.opened_at, EXEC.borrowFeePer4h);
    expect(p.realized_pnl).toBeCloseTo((entry.avg_price - p.exit_price) * 150 - exitFee - entry.fees - borrow, 4);
    expect(p.realized_pnl).toBeGreaterThan(0);
    expect(paper.cash).toBeCloseTo(START + p.realized_pnl, 4);
    expect(paper.positions.size).toBe(0);
  });

  test('price rallies to the stop: the short is covered at a loss', async () => {
    const id = 'coinbase:SHB-USD';
    setBook(id, 99.99, 100.01);
    const { orderId } = await paper.submitEntry(req(id));
    setBook(id, 102.5, 102.52);
    const p = await untilClosed(orderId);
    expect(p.exit_reason).toBe('stop');
    expect(p.realized_pnl).toBeLessThan(0);
  });
});
