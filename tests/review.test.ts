// Per-trade strategy review (review-v1): retire rules, audit trail, startup check, and operator reactivation.
import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { openDb, getDb } from '../server/core/db';
import { seedStrategies, listStrategies, setStrategyStage } from '../server/trading/research';
import { scoreRecord, reviewTrade, reviews, startupCheck, REVIEW_RULES } from '../server/trading/review';
import { setDeepEvidenceOverride, DEEP_RULES, type DeepFile, type DeepResult } from '../server/trading/deep-evidence';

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

describe('a strategy whose year-long test is robust', () => {
  const params = () => listStrategies().find((s) => s.id === TP)!.params;
  const st = (n: number, avgR: number) => ({ n, avgR, pf: 1.3, win: 0.37, sumR: n * avgR });
  beforeEach(() => {
    const r: DeepResult = { id: TP, tf: '1h', params: params(), coins: 40, from: 0, to: 1, mid: 0.5, all: st(2000, 0.15), halves: [st(1000, 0.15), st(1000, 0.14)],
      control: [st(2000, 0), st(2000, 0)], edge: [0.15, 0.14], positiveCoins: 30, byCoin: {}, exits: {}, verdict: 'robust', reason: 'robust test', secs: 1 };
    setDeepEvidenceOverride({ ts: Date.now(), venue: 'futures', costs: {}, rules: DEEP_RULES, results: { [TP]: r } } as DeepFile);
  });
  afterEach(() => setDeepEvidenceOverride(undefined));

  test('a losing streak or a weak 5-trade sample is normal bad luck for it, so it keeps trading', () => {
    for (let i = 0; i < REVIEW_RULES.maxConsecLosses; i++) closed(S, -10);
    expect(scoreRecord(TP, V, Infinity, params()).retire).toBe(false);
    for (const p of [-50, 10, -50, -50]) closed(S, p);
    const r = scoreRecord(TP, V, Infinity, params());
    expect(r.retire).toBe(false);
    expect(r.robust).toBe(true);
    expect(r.minTrades).toBe(REVIEW_RULES.robust.minTrades);
  });
  test(`${REVIEW_RULES.robust.minTrades} trades that clearly lose retire it`, () => {
    for (let i = 0; i < REVIEW_RULES.robust.minTrades; i++) closed(S, i % 5 === 0 ? 10 : -10);
    const r = scoreRecord(TP, V, Infinity, params());
    expect(r.retire).toBe(true);
    expect(r.reasons.join(' ')).toContain(`${REVIEW_RULES.robust.minTrades} trades`);
  });
  test('the all-time loss cap still retires it', () => {
    closed(S, -2500);
    expect(scoreRecord(TP, V, Infinity, params()).retire).toBe(true);
  });
  test('without the live parameters, or for other ones, the short-sample rules apply', () => {
    for (let i = 0; i < REVIEW_RULES.maxConsecLosses; i++) closed(S, -10);
    expect(scoreRecord(TP, V).retire).toBe(true);
    expect(scoreRecord(TP, V, Infinity, { ...params(), extra: 1 }).retire).toBe(true);
  });
  test('the record with the market pause on decides, whichever way the whole one reads', () => {
    const r: DeepResult = { id: TP, tf: '1h', params: params(), coins: 40, from: 0, to: 1, mid: 0.5, all: st(2000, 0), halves: [st(1000, 0.03), st(1000, -0.03)],
      control: [st(2000, 0), st(2000, 0)], edge: [0.03, -0.03], positiveCoins: 20, byCoin: {}, exits: {}, verdict: 'mixed', reason: 'mixed test', secs: 1 };
    const gated = { all: st(900, 0.1), halves: [st(450, 0.13), st(450, 0.08)] as [ReturnType<typeof st>, ReturnType<typeof st>], edge: [0.1, 0.1] as [number, number], positiveCoins: 29, reason: 'gated test' };
    const use = (x: DeepResult) => setDeepEvidenceOverride({ ts: Date.now(), venue: 'futures', costs: {}, rules: DEEP_RULES, results: { [TP]: x } } as DeepFile);
    for (let i = 0; i < REVIEW_RULES.maxConsecLosses; i++) closed(S, -10);
    use(r);
    expect(scoreRecord(TP, V, Infinity, params()).retire).toBe(true); // a result from before the pause was measured
    use({ ...r, gated: { ...gated, verdict: 'robust' } });
    expect(scoreRecord(TP, V, Infinity, params()).retire).toBe(false);
    use({ ...r, verdict: 'robust', gated: { ...gated, verdict: 'mixed' } });
    expect(scoreRecord(TP, V, Infinity, params()).retire).toBe(true);
  });
  test('the per-trade review and the startup check use these rules', async () => {
    let last = '';
    for (let i = 0; i < REVIEW_RULES.maxConsecLosses; i++) last = closed(S, -10);
    const rv = await reviewTrade(last, { research: false });
    expect(rv?.verdict).toBe('keep');
    expect(rv?.reasons[0]).toContain('a year of history says it works');
    expect(startupCheck()).toEqual([]);
    expect(stage(TP)).toBe('paper');
  });
});

test('a trade opened before new parameters is judged on the version that trades now (Dec 20)', async () => {
  getDb().run('DELETE FROM positions'); getDb().run('DELETE FROM audit_log');
  getDb().run(`UPDATE strategies SET stage='paper', approved_modes='["paper"]'`);
  for (let i = 0; i < 4; i++) closed(S, -10);
  getDb().run(`UPDATE strategies SET version='1.0.1' WHERE id='${TP}'`);
  try {
    const last = closed(S, -10); // still tagged 1.0.0: it opened before the new version
    const rv = await reviewTrade(last, { research: false });
    expect(rv?.verdict).toBe('keep');
    expect(rv?.version).toBe('1.0.1');
    expect(stage(TP)).toBe('paper');
  } finally { getDb().run(`UPDATE strategies SET version='${V}' WHERE id='${TP}'`); }
});
