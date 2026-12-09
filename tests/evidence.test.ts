// Research evidence can shrink a live strategy's bets (never grow them), and forward shadow evidence can lift that cap.
import { beforeAll, describe, expect, test } from 'bun:test';
import { openDb, getDb, j } from '../server/core/db';
import { evidenceSizeCap, EVIDENCE_RULES, PROMOTION_RULES } from '../server/trading/shadow';
import { evaluateRisk, DEFAULT_POLICY } from '../server/trading/risk';

const DAY = 86_400_000;
beforeAll(() => { openDb(':memory:'); });
let n = 0;
const wf = (strategy: string, coin: string, oos: { trades: number; grossProfit: number; grossLoss: number }) =>
  getDb().query('INSERT INTO backtests (id, ts, strategy_id, instrument, kind, result) VALUES (?,?,?,?,?,?)').run(`b${n++}`, Date.now() - DAY, strategy, coin, 'walkforward', j({ oos }));
const shadow = (strategy: string, ret: number) =>
  getDb().query("INSERT INTO shadow_trades (id, ts, strategy_id, status, ret, ret_fut) VALUES (?,?,?,'closed',?,?)").run(`s${n++}`, Date.now() - DAY, strategy, ret, ret);

describe('evidenceSizeCap', () => {
  test('a strategy that loses after costs across enough coins and trades is capped at the minimum size', () => {
    for (const c of ['BTC', 'ETH', 'SOL']) wf('loser', `coinbase:${c}-USD`, { trades: 40, grossProfit: 0.2, grossLoss: 1 });
    const e = evidenceSizeCap('loser@1.0.0');
    expect(e.cap).toBe(EVIDENCE_RULES.cap);
    expect(e.reason).toContain('loses after costs');
  });
  test('too little evidence, or a winning record, leaves the size alone', () => {
    for (const c of ['BTC', 'ETH']) wf('two_coins', `coinbase:${c}-USD`, { trades: 80, grossProfit: 0.2, grossLoss: 1 });
    expect(evidenceSizeCap('two_coins').cap).toBe(1);
    for (const c of ['BTC', 'ETH', 'SOL']) wf('few_trades', `coinbase:${c}-USD`, { trades: 20, grossProfit: 0.2, grossLoss: 1 });
    expect(evidenceSizeCap('few_trades').cap).toBe(1);
    for (const c of ['BTC', 'ETH', 'SOL']) wf('winner', `coinbase:${c}-USD`, { trades: 60, grossProfit: 1.5, grossLoss: 1 });
    expect(evidenceSizeCap('winner').cap).toBe(1);
  });
  test('a profitable forward shadow record (the promotion bar) lifts the cap', () => {
    for (const c of ['BTC', 'ETH', 'SOL']) wf('comeback', `coinbase:${c}-USD`, { trades: 50, grossProfit: 0.5, grossLoss: 1 });
    for (let i = 0; i < PROMOTION_RULES.minTrades - 1; i++) shadow('comeback', i % 3 === 0 ? -0.004 : 0.006);
    expect(evidenceSizeCap('comeback').cap).toBe(EVIDENCE_RULES.cap); // one trade short of the bar
    shadow('comeback', 0.006);
    const e = evidenceSizeCap('comeback');
    expect(e.cap).toBe(1);
    expect(e.reason).toContain('shadow trades are profitable');
  });
});

test('the risk gate applies the capped size and records why', () => {
  const intent = { clientOrderId: 'c1', instrumentId: 'coinbase:BTC-USD', asset: 'BTC', side: 'buy', type: 'limit', refPrice: 100, stop: 99, takeProfit: 103, strategyId: 'loser@1.0.0', mode: 'paper' } as any;
  const state = (sizeMult: number, sizeReason?: string) => ({
    now: Date.now(), killed: false, mode: 'paper', equity: 100_000, peakEquity: 100_000, dayStartEquity: 100_000, positions: [], workingOrders: 0, ordersLastHour: 0,
    seenClientOrderIds: new Set<string>(), lastExitAt: new Map(), strategyApproved: true, venueLive: true, correlations: {}, feeRate: 0.0025, makerFeeRate: 0.0015,
    book: { bids: [{ p: 99.99, s: 1e6 }], asks: [{ p: 100.01, s: 1e6 }], ts: Date.now(), valid: true }, sizeMult, sizeReason,
  } as any);
  const full = evaluateRisk(intent, state(1), DEFAULT_POLICY);
  const capped = evaluateRisk(intent, state(0.25, 'research says it loses after costs'), DEFAULT_POLICY);
  const sizeCheck = (d: any) => d.checks.find((c: any) => c.name === 'adaptive_size');
  expect(sizeCheck(capped).detail).toContain('research says it loses after costs');
  expect(capped.qty).toBeCloseTo(full.qty * 0.25, 8);
});
