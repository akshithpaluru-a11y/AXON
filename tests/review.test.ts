// Per-trade strategy review (review-v1): retire rules, audit trail, startup check, and operator reactivation.
import { beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { openDb, getDb } from '../server/core/db';
import { seedStrategies, listStrategies, setStrategyStage } from '../server/trading/research';
import { scoreRecord, reviewTrade, reviews, startupCheck, REVIEW_RULES } from '../server/trading/review';

const T0 = Date.UTC(2026, 10, 1);
let n = 0;
function closed(strategy: string, pnl: number, at = T0 + n * 60_000) {
  const id = `p${++n}`;
  getDb().query(`INSERT INTO positions (id, instrument, asset, side, qty, entry_price, opened_at, closed_at, exit_price, strategy, realized_pnl, fees, status, mode, exit_reason)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, 'coinbase:SOL-USD', 'SOL', 'long', 10, 100, at - 30_000, at, 100 + pnl / 10, strategy, pnl, 1, 'closed', 'paper', pnl < 0 ? 'stop' : 'target');
  return id;
}
const stage = (id: string) => listStrategies().find((s) => s.id === id)!.stage;
const TP = 'trend_pullback', V = '1.0.0', S = `${TP}@${V}`;

beforeAll(() => { openDb(':memory:'); seedStrategies(); });
beforeEach(() => {
  getDb().run('DELETE FROM positions'); getDb().run('DELETE FROM audit_log');
  getDb().run(`UPDATE strategies SET stage='paper', approved_modes='["paper"]'`);
});

describe('retire rules', () => {
  test('four losses is too few to judge', () => {
    for (let i = 0; i < 4; i++) closed(S, -50);
    const r = scoreRecord(TP, V);
    expect(r.retire).toBe(false);
    expect(r.stats.consecLosses).toBe(4);
  });
  test(`${REVIEW_RULES.maxConsecLosses} losses in a row retires`, () => {
    for (let i = 0; i < REVIEW_RULES.maxConsecLosses; i++) closed(S, -10);
    const r = scoreRecord(TP, V);
    expect(r.retire).toBe(true);
    expect(r.reasons.join(' ')).toContain('losses in a row');
  });
  test('a negative record with a weak profit factor retires even without a long streak', () => {
    for (const p of [-50, -50, 10, -50, -50]) closed(S, p);
    const r = scoreRecord(TP, V);
    expect(r.stats.consecLosses).toBe(2);
    expect(r.retire).toBe(true);
    expect(r.reasons.join(' ')).toContain('profit factor');
  });
  test('one loss beyond the all-time cap retires immediately', () => {
    closed(S, -2500);
    expect(scoreRecord(TP, V).retire).toBe(true);
  });
  test('a profitable record keeps trading', () => {
    for (const p of [40, -20, 35, -20, 50, -20]) closed(S, p);
    expect(scoreRecord(TP, V).retire).toBe(false);
  });
});

describe('reviewTrade', () => {
  test('a retire verdict stops the strategy, is audited once, and is not repeated', async () => {
    let last = '';
    for (let i = 0; i < 5; i++) last = closed(S, -10);
    const rv = await reviewTrade(last, { research: false });
    expect(rv?.verdict).toBe('retire');
    expect(stage(TP)).toBe('retired');
    expect(reviews().filter((r) => r.positionId === last)).toHaveLength(1);
    expect(await reviewTrade(last, { research: false })).toBeNull();
  });
  test('a short record is kept and says why', async () => {
    const id = closed(S, -10);
    const rv = await reviewTrade(id, { research: false });
    expect(rv?.verdict).toBe('keep');
    expect(rv?.reasons[0]).toContain('too few to judge');
    expect(stage(TP)).toBe('paper');
  });
  test('a backfilled review records the verdict but changes nothing', async () => {
    let last = '';
    for (let i = 0; i < 5; i++) last = closed(S, -10);
    const rv = await reviewTrade(last, { backfill: true });
    expect(rv?.verdict).toBe('retire');
    expect(stage(TP)).toBe('paper');
  });
});

describe('startup check and reactivation', () => {
  test('retires a trading strategy whose record already meets a rule, and leaves good ones alone', () => {
    for (let i = 0; i < 5; i++) closed(S, -10);
    closed('breakout_volume@1.0.0', 25);
    const out = startupCheck();
    expect(out.map((o) => o.strategy)).toEqual([TP]);
    expect(stage(TP)).toBe('retired');
    expect(stage('breakout_volume')).toBe('paper');
  });
  test('after the operator reactivates, earlier trades no longer count toward the sample rules', () => {
    for (let i = 0; i < 5; i++) closed(S, -10);
    setStrategyStage(TP, 'paper', 'operator');
    expect(scoreRecord(TP, V).retire).toBe(false);
    expect(startupCheck()).toEqual([]);
    expect(stage(TP)).toBe('paper');
  });
  test('at 2% risk per trade the loss cap widens to four stop-outs (8%)', async () => {
    const { paper } = await import('../server/trading/paper');
    const before = paper.policy;
    paper.policy = { ...before, riskPerTradePct: 0.02 };
    try {
      closed(S, -2500);
      expect(scoreRecord(TP, V).retire).toBe(false);
      closed(S, 40); closed(S, -3000); closed(S, -3000);
      expect(scoreRecord(TP, V).reasons.join(' ')).toContain('8% cap');
    } finally { paper.policy = before; }
  });
  test('the all-time loss cap still applies after reactivation', () => {
    closed(S, -2500);
    setStrategyStage(TP, 'paper', 'operator');
    expect(scoreRecord(TP, V).retire).toBe(true);
  });
});
