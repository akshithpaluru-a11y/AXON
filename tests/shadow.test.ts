// Shadow trades must be priced exactly like backtest trades (same fills, exits and costs), follow one signal per
// strategy and instrument at a time, record what the live bot did with each signal, and only promote a strategy with
// enough forward and historical evidence.
import { beforeAll, describe, expect, test } from 'bun:test';
import type { Candle } from '../shared/types';
import { newShadow, stepShadow, type ShadowCosts } from '../shared/shadow';
import { backtest, DEFAULT_BT } from '../server/trading/backtest';
import { EXEC } from '../server/trading/exec-config';
import type { StrategyDef } from '../server/trading/strategies';
import { openDb, getDb, j } from '../server/core/db';
import { openShadow, markShadow, classifyCandidate, advanceShadows, shadowStats, promotionStatus, PROMOTION_RULES } from '../server/trading/shadow';

const M5 = 300_000;
const LIMIT: ShadowCosts = { style: 'limit', makerFee: 0.0015, takerFee: 0.0025, slippageBps: 3, borrowPer4h: 0.0002, ttlBars: 1 };
const MARKET: ShadowCosts = { ...LIMIT, style: 'market' };
const bar = (i: number, o: number, h: number, l: number, c: number): Candle => ({ t: i * M5, o, h, l, c, v: 10 });
const run = (sig: Parameters<typeof newShadow>[0], bs: Candle[], c = LIMIT) => bs.reduce((s, b) => stepShadow(s, b, c), newShadow(sig));

describe('stepShadow', () => {
  const long = { direction: 'long' as const, ref: 100, stop: 98, target: 104, maxBars: 5 };
  test('limit long: fills only on a trade-through, exits at target as maker on a later bar', () => {
    const s = run(long, [bar(1, 100.5, 101, 99.5, 100.2), bar(2, 100.2, 104.5, 100, 104)]);
    expect(s.status).toBe('closed');
    expect(s.entry).toBe(100);
    expect(s.exitReason).toBe('target');
    expect(s.ret).toBeCloseTo(0.04 - 0.0015 - 0.0015 * 1.04, 10);
    expect(s.rMult).toBeCloseTo(s.ret! / 0.02, 10);
  });
  test('a touch is not a fill; unfilled after the TTL it is missed', () => {
    expect(run(long, [bar(1, 101, 102, 100, 101.5)]).status).toBe('missed');
  });
  test('no take-profit on the fill bar; stop is checked first and gaps exit at the open', () => {
    expect(run(long, [bar(1, 100.5, 105, 99.5, 104.8)]).status).toBe('open');
    const both = run(long, [bar(1, 100.5, 101, 99.5, 100), bar(2, 100, 105, 97, 101)]);
    expect(both.exitReason).toBe('stop');
    expect(both.exit).toBeCloseTo(98 * (1 - 0.0003), 10);
    const gap = run(long, [bar(1, 100.5, 101, 99.5, 100), bar(2, 96, 97, 95, 96.5)]);
    expect(gap.exitReason).toBe('stop_gap');
    expect(gap.exit).toBeCloseTo(96 * (1 - 0.0003), 10);
  });
  test('time stop at the close after maxBars bars past the fill', () => {
    const quiet = Array.from({ length: 6 }, (_, k) => bar(2 + k, 100.1, 100.6, 99.8, 100.3));
    const s = run(long, [bar(1, 100.5, 101, 99.5, 100), ...quiet]);
    expect(s.exitReason).toBe('time_stop');
    expect(s.held).toBe(5);
  });
  test('short pays borrow; market style fills at the next open and may hit target that bar', () => {
    const sh = run({ direction: 'short', ref: 100, stop: 102, target: 96, maxBars: 5 }, [bar(1, 99.5, 100.5, 99, 99.8), bar(2, 99.8, 100, 95.5, 96)]);
    expect(sh.exitReason).toBe('target');
    expect(sh.ret).toBeCloseTo(0.04 - 0.0015 - 0.0015 * 0.96 - 0.0002, 10);
    const mk = run(long, [bar(1, 100.2, 104.5, 100, 104)], MARKET);
    expect(mk.entry).toBeCloseTo(100.2 * 1.0003, 10);
    expect(mk.exitReason).toBe('target');
  });
});

describe('shadow matches the backtester', () => {
  // A strategy that signals exactly once, at bar 60, with fixed levels: the backtest's only trade must equal the shadow.
  const series = (): Candle[] => {
    const out: Candle[] = [];
    let p = 100;
    for (let i = 0; i < 120; i++) { const d = Math.sin(i / 3) * 0.6; const o = p; p = p + d; out.push({ t: i * M5, o, h: Math.max(o, p) + 0.4, l: Math.min(o, p) - 0.4, c: p, v: 10 }); }
    return out;
  };
  for (const [style, dir] of [['limit', 'long'], ['limit', 'short'], ['market', 'long'], ['market', 'short']] as const) {
    test(`${style} ${dir}`, () => {
      const bs = series();
      const at = 60, ref = bs[at].c, k = dir === 'long' ? 1 : -1;
      const sig = { direction: dir, ref, stop: ref - k * 1.2, target: ref + k * 1.5, maxBars: 8, barTime: bs[at].t, rationale: '', evidence: [] };
      const strat = { id: 'once', version: '1', name: 'once', tf: '5m', regimes: [], direction: dir, defaults: {}, grid: {}, minBars: 50, description: '',
        evaluate: (w: Candle[]) => (w.at(-1)!.t === bs[at].t ? sig : null) } as unknown as StrategyDef;
      const cfg = { ...DEFAULT_BT, orderStyle: style, makerFeeRate: 0.0015, feeRate: 0.0025, slippageBps: 3, limitTtlBars: 1 };
      const bt = backtest(bs, strat, {}, cfg);
      const sh = run(sig, bs.slice(at + 1), { ...LIMIT, style, borrowPer4h: EXEC.borrowFeePer4h, timeExit: cfg.timeExit }); // the backtester charges the venue's borrow
      if (!bt.trades.length) { expect(sh.status).toBe('missed'); return; }
      const tr = bt.trades[0];
      expect(sh.status).toBe('closed');
      expect(sh.entry).toBeCloseTo(tr.entry, 9);
      expect(sh.exit).toBeCloseTo(tr.exit, 9);
      expect(sh.exitReason).toBe(tr.reason);
      expect(sh.ret).toBeCloseTo(tr.ret, 9);
    });
  }
});

describe('shadow tracker (database)', () => {
  beforeAll(() => { openDb(':memory:'); });
  const sig = (t: number, dir: 'long' | 'short' = 'long') => ({ direction: dir, ref: 100, stop: dir === 'long' ? 98 : 102, target: dir === 'long' ? 104 : 96, maxBars: 5, barTime: t, rationale: '', evidence: [] });

  test('one active shadow per strategy and instrument; a finished one frees the slot', () => {
    const a = openShadow({ strategy: 'x@1', strategyId: 'x', stage: 'paper', instrument: 'coinbase:BTC-USD', asset: 'BTC', tf: '5m', sig: sig(0) });
    expect(a).toBeTruthy();
    expect(openShadow({ strategy: 'x@1', strategyId: 'x', stage: 'paper', instrument: 'coinbase:BTC-USD', asset: 'BTC', tf: '5m', sig: sig(M5) })).toBeNull();
    expect(openShadow({ strategy: 'y@1', strategyId: 'y', stage: 'research', instrument: 'coinbase:BTC-USD', asset: 'BTC', tf: '5m', sig: sig(0) })).toBeTruthy();
    const closed = advanceShadows('BTC', '5m', [bar(1, 100.5, 101, 99.5, 100.2), bar(2, 100.2, 104.5, 100, 104)]);
    expect(closed).toBe(2);
    expect(openShadow({ strategy: 'x@1', strategyId: 'x', stage: 'paper', instrument: 'coinbase:BTC-USD', asset: 'BTC', tf: '5m', sig: sig(3 * M5) })).toBeTruthy();
  });

  test('a hole in the bar store voids the shadow instead of guessing', () => {
    openShadow({ strategy: 'g@1', strategyId: 'g', stage: 'paper', instrument: 'coinbase:ETH-USD', asset: 'ETH', tf: '5m', sig: sig(0) });
    advanceShadows('ETH', '5m', [bar(10, 100.5, 101, 99.5, 100.2)]);
    expect((getDb().query("SELECT status, exit_reason FROM shadow_trades WHERE strategy_id='g'").get() as any)).toEqual({ status: 'void', exit_reason: 'data_gap' });
  });

  test('classifies what the live bot did with each signal', () => {
    const db = getDb();
    const cand = (id: string, status: string, reasons: unknown, orderId: string | null = null) =>
      db.query('INSERT INTO candidates (id, ts, instrument, strategy, direction, score, status, reasons, order_id) VALUES (?,?,?,?,?,?,?,?,?)').run(id, 1, 'i', 's', 'long', 60, status, j(reasons), orderId);
    cand('c1', 'ordered', {});
    cand('c2', 'rejected', { reject: 'regime_mismatch: range not in [trending_down]' });
    cand('c3', 'rejected', { reject: 'score 55 < 60' });
    db.query('INSERT INTO orders (id, client_order_id, ts, reject_reason) VALUES (?,?,?,?)').run('o4', 'co4', 1, 'book_participation: order 73.9% of depth; cost_vs_target: round-trip cost 55% of target');
    cand('c4', 'risk_rejected', {}, 'o4');
    cand('c5', 'expired', {});
    expect(classifyCandidate('c1')).toEqual({ outcome: 'traded', blockedBy: null });
    expect(classifyCandidate('c2').blockedBy).toBe('regime');
    expect(classifyCandidate('c3').blockedBy).toBe('score');
    expect(classifyCandidate('c4').blockedBy).toBe('risk:book_participation+cost_vs_target');
    expect(classifyCandidate('c5').blockedBy).toBe('expired');
    expect(classifyCandidate(null).blockedBy).toBe('not_routed');
    const id = openShadow({ strategy: 'z@1', strategyId: 'z', stage: 'paper', instrument: 'coinbase:SOL-USD', asset: 'SOL', tf: '5m', sig: sig(0) });
    markShadow(id, 'c4');
    expect(getDb().query('SELECT outcome, blocked_by FROM shadow_trades WHERE id=?').get(id)).toEqual({ outcome: 'blocked', blocked_by: 'risk:book_participation+cost_vs_target' });
  });

  test('stats group by strategy and by blocking rule', () => {
    const st = shadowStats(7, new Map([['x', { stage: 'paper', approved_at: 0 }]]));
    expect(st.totals.closed).toBeGreaterThanOrEqual(2);
    expect(st.byStrategy.find((r) => r.id === 'x')!.closed).toBe(1);
    expect(st.byBlock.some((r) => r.rule === 'risk:book_participation+cost_vs_target')).toBe(true);
    expect(st.byStrategy.find((r) => r.id === 'y')!.stage).toBe('research');
  });

  test('promotion needs enough profitable shadow trades AND a positive cross-coin history test', () => {
    const db = getDb();
    const ins = db.query("INSERT INTO shadow_trades (id, ts, strategy_id, stage, status, ret, ret_fut) VALUES (?,?,?,?,?,?,?)");
    const t = Date.now();
    for (let k = 0; k < PROMOTION_RULES.minTrades; k++) { const r = k % 3 === 0 ? -0.004 : 0.006; ins.run(`p${k}`, t, 'cand', 'research', 'closed', r, r); }
    const before = promotionStatus([{ id: 'cand', stage: 'research', approved_at: t - 1000 }])[0];
    expect(before.shadow.closed).toBe(PROMOTION_RULES.minTrades);
    expect(before.ready).toBe(false); // no history test yet
    const bt = db.query("INSERT INTO backtests (id, ts, strategy_id, instrument, kind, result) VALUES (?,?,?,?,?,?)");
    for (const inst of ['a', 'b', 'c']) bt.run(`bt-${inst}`, t, 'cand', inst, 'walkforward', j({ oos: { trades: 20, grossProfit: 300, grossLoss: 200 } }));
    expect(promotionStatus([{ id: 'cand', stage: 'research', approved_at: t - 1000 }])[0].ready).toBe(true);
    // evidence from before the last stage change does not count
    expect(promotionStatus([{ id: 'cand', stage: 'retired', approved_at: t + 1000 }])[0].ready).toBe(false);
    // paper strategies are never "promoted"
    expect(promotionStatus([{ id: 'cand', stage: 'paper', approved_at: 0 }])).toEqual([]);
  });
});
