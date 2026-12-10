// "Setups today" on the BOT page: each live signal must be reported with what really happened to it (read back from
// the candidate, order, position and shadow records), and the 30-day count must come from the live strategy code.
import { beforeAll, describe, expect, test } from 'bun:test';
import type { Candle } from '../shared/types';
import { openDb, getDb, j } from '../server/core/db';
import { setupsSince, recentRate } from '../server/trading/setups';

const H = 3_600_000;
const T = 1_800_000_000_000;

describe('setupsSince', () => {
  beforeAll(() => {
    openDb(':memory:');
    const db = getDb();
    const cand = (id: string, ts: number, status: string, reasons: unknown, orderId: string | null) =>
      db.query('INSERT INTO candidates (id, ts, instrument, strategy, direction, score, status, reasons, order_id) VALUES (?,?,?,?,?,?,?,?,?)')
        .run(id, ts, 'coinbase:APE-USD', 'breakout_week@1.0.0', 'long', 75, status, j(reasons), orderId);
    const order = (id: string, status: string, reject: string | null, pos: string | null) =>
      db.query('INSERT INTO orders (id, client_order_id, ts, instrument, status, reject_reason, position_id) VALUES (?,?,?,?,?,?,?)').run(id, `ax-${id}`, T, 'coinbase:APE-USD', status, reject, pos);
    cand('c_refused', T + 1 * H, 'risk_rejected', { parts: [] }, 'o1');
    order('o1', 'rejected', 'spread: spread 69.42 bps; book_participation: order 269.5% of resting depth', null);
    cand('c_regime', T + 2 * H, 'rejected', { reject: 'regime_mismatch: trending_down not in [range]' }, null);
    cand('c_score', T + 3 * H, 'rejected', { reject: 'score 55 < 60' }, null);
    cand('c_traded', T + 4 * H, 'ordered', {}, 'o2');
    order('o2', 'filled', null, 'p1');
    db.query('INSERT INTO positions (id, instrument, asset, status, realized_pnl) VALUES (?,?,?,?,?)').run('p1', 'coinbase:APE-USD', 'APE', 'closed', 12.5);
    cand('c_unfilled', T + 5 * H, 'ordered', {}, 'o3');
    order('o3', 'cancelled', null, null);
    cand('c_routed', T + 6 * H, 'routed', {}, null);
    cand('c_old', T - 2 * H, 'rejected', { reject: 'score 10 < 60' }, null);
    db.query('INSERT INTO shadow_trades (id, ts, strategy_id, stage, instrument, asset, tf, direction, signal_t, ref, stop, target, candidate_id, status, entry, r_mult, r_mult_fut) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('sh1', T, 'breakout_week', 'paper', 'coinbase:APE-USD', 'APE', '1h', 'long', T, 100, 90, 140, 'c_refused', 'open', 100, null, null);
    db.query('INSERT INTO shadow_trades (id, ts, strategy_id, stage, instrument, asset, tf, direction, signal_t, ref, stop, target, candidate_id, status, entry, exit_reason, r_mult, r_mult_fut) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('sh2', T, 'breakout_week', 'paper', 'coinbase:APE-USD', 'APE', '1h', 'long', T, 100, 90, 140, 'c_traded', 'closed', 100, 'target', 3.9, 3.95);
  });

  test('each signal says what happened and why, newest first, and nothing from before `since`', () => {
    const s = setupsSince(T, () => 105);
    expect(s.map((x) => x.id)).toEqual(['c_routed', 'c_unfilled', 'c_traded', 'c_score', 'c_regime', 'c_refused']);
    const by = Object.fromEntries(s.map((x) => [x.id, x]));
    expect(by.c_refused.result).toBe('refused');
    expect(by.c_refused.reason).toContain('spread 69.42 bps');
    expect(by.c_regime.result).toBe('skipped');
    expect(by.c_regime.reason).toBe('wrong market type for this strategy');
    expect(by.c_score.reason).toBe('score 55 under the 60 needed');
    expect(by.c_traded.result).toBe('traded');
    expect(by.c_traded.pnl).toBe(12.5);
    expect(by.c_traded.positionId).toBe('p1');
    expect(by.c_unfilled.result).toBe('unfilled');
    expect(by.c_routed.result).toBe('deciding');
    expect(by.c_refused.asset).toBe('APE');
    expect(by.c_refused.strategy).toBe('breakout_week');
  });

  test('the shadow trade shows how the signal has done since: live R when open, final R when closed', () => {
    const s = Object.fromEntries(setupsSince(T, () => 105).map((x) => [x.id, x]));
    expect(s.c_refused.shadow?.live).toBe(true);
    expect(s.c_refused.shadow?.r).toBeCloseTo(0.5, 10); // (105 - 100) / (100 - 90)
    expect(s.c_traded.shadow?.status).toBe('closed');
    expect(s.c_traded.shadow?.r).toBeCloseTo(3.95, 10); // futures venue by default
    expect(s.c_score.shadow).toBeNull();
    expect(setupsSince(T, () => null).find((x) => x.id === 'c_refused')?.shadow?.r).toBeNull(); // no price: no guess
  });
});

describe('recentRate', () => {
  // Flat market with one sharp hourly rise 5 days ago: momentum_24h must fire exactly once, on that day.
  const now = Date.now();
  const last = Math.floor(now / H) * H - H; // last closed bar
  const jumpAt = last - 5 * 24 * H;
  const series: Candle[] = [];
  for (let t = last - 45 * 24 * H; t <= last; t += H) {
    const c = t < jumpAt ? 100 : 130;
    series.push(t === jumpAt ? { t, o: 100, h: 130, l: 100, c: 130, v: 1 } : { t, o: c, h: c + 0.5, l: c - 0.5, c, v: 1 });
  }
  const hist = series.slice(0, -48), mem = series.slice(-300);
  const load = (_a: string, _tf: string, from: number) => hist.filter((b) => b.t >= from);

  test('replays the live code over history topped up with the bars in memory, by day', () => {
    const r = recentRate([{ id: 'momentum_24h', tf: '1h', params: null }], ['TEST'], () => mem, 30, 0, load);
    expect(r.days).toHaveLength(30);
    expect(r.days.reduce((a, d) => a + d.n, 0)).toBe(1);
    const day = new Date(jumpAt + H).toISOString().slice(0, 10);
    expect(r.days.find((d) => d.d === day)?.n).toBe(1);
    expect(r.perDay).toBeCloseTo(1 / 29, 10); // today is not over, so it is left out of the average
    expect(r.strategies).toEqual(['momentum_24h']);
  });

  test('strategies on other timeframes are listed as not replayed, not counted as zero', () => {
    const r = recentRate([{ id: 'trend_pullback', tf: '5m', params: null }], ['TEST'], () => mem, 30, 0, load);
    expect(r.skipped).toEqual(['trend_pullback']);
    expect(r.days.every((d) => d.n === 0)).toBe(true);
  });
});
