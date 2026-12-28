// Long-history evidence: the verdict rules, the random-timing control, a full replay on a synthetic market whose answer
// is known, and how the verdict changes promotion, retirement and bet size.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import type { Candle } from '../shared/types';
import { breadthHistory, controlSignals, deepEvaluate, gateSignals, judge, setDeepEvidenceOverride, stats, DEEP_RULES, type DeepFile, type DeepResult, type Stats } from '../server/trading/deep-evidence';
import type { StrategyDef, StrategySignal } from '../server/trading/strategies';
import type { SignalCache } from '../server/trading/backtest';
import { openDb, getDb } from '../server/core/db';
import { promotionStatus, demotionStatus, evidenceSizeCap, EVIDENCE_RULES, DEEP_RULES_USE, PROMOTION_RULES } from '../server/trading/shadow';
import { refreshDue } from '../server/trading/deep-refresh';

const S = (n: number, avgR: number): Stats => ({ n, avgR, pf: null, win: 0.5, sumR: n * avgR });

describe('judge', () => {
  const all = (pf: number): Stats => ({ ...S(400, 0.1), pf });
  test('too few trades in a half is thin, whatever the results', () => {
    expect(judge([S(59, 1), S(300, 1)], [1, 1], all(3), 16).verdict).toBe('thin');
  });
  test('losing in both halves is negative', () => {
    expect(judge([S(200, -0.05), S(200, -0.01)], [0.1, 0.1], all(0.9), 3).verdict).toBe('negative');
  });
  test('robust needs both halves, both edges over random, profit factor and breadth', () => {
    const ok = judge([S(200, 0.1), S(200, 0.08)], [0.05, 0.02], all(1.3), 10);
    expect(ok.verdict).toBe('robust');
    expect(judge([S(200, 0.1), S(200, 0.01)], [0.05, 0.02], all(1.3), 10).verdict).toBe('mixed'); // second half too thin an edge
    expect(judge([S(200, 0.1), S(200, 0.08)], [0.05, -0.01], all(1.3), 10).verdict).toBe('mixed'); // no better than random shorts in a bear year
    expect(judge([S(200, 0.1), S(200, 0.08)], [0.05, 0.02], all(1.05), 10).verdict).toBe('mixed');
    expect(judge([S(200, 0.1), S(200, 0.08)], [0.05, 0.02], all(1.3), 7).verdict).toBe('mixed');
  });
});

describe('the market pause in the long-history test', () => {
  const HR = 3_600_000, N = 1300;
  // ten coins: `up` of them rise all the way, the rest fall
  const coins = (up: number) => Array.from({ length: 10 }, (_, k) => Array.from({ length: N }, (_, i): Candle => { const c = k < up ? 100 + i : 2000 - i; return { t: i * HR, o: c, h: c, l: c, c, v: 1 }; }));
  const sig = (direction: 'long' | 'short', t: number) => ({ direction, ref: 1, stop: 1, target: 1, maxBars: 1, barTime: t, rationale: '', evidence: [] }) as StrategySignal;
  test('breadth counts coins above their 50-day average, once there are 50 days and 10 coins', () => {
    const b = breadthHistory(coins(2));
    expect(b.has(1198 * HR)).toBe(false);
    expect(b.get(1199 * HR)).toBe(0.2);
    expect(breadthHistory(coins(2).slice(1)).size).toBe(0);
  });
  test('shorts pass only in a weak market, longs only in a healthy one, and nothing passes without a reading', () => {
    const bars = coins(0)[0], cache = (d: 'long' | 'short') => bars.map((b) => sig(d, b.t));
    const passed = (up: number, d: 'long' | 'short') => gateSignals(bars, cache(d), HR, breadthHistory(coins(up))).filter(Boolean).length;
    expect([passed(2, 'short'), passed(2, 'long')]).toEqual([N - 1199, 0]);
    expect([passed(3, 'short'), passed(3, 'long')]).toEqual([0, N - 1199]);
  });
  test('a shorter bar reads the last hourly bar that had closed by then, never a later one', () => {
    const breadth = new Map([[0, 0.1], [HR, 0.9]]), bars = [45, 60, 90, 105].map((m) => ({ t: m * 60_000, o: 1, h: 1, l: 1, c: 1, v: 1 }));
    expect(gateSignals(bars, bars.map((b) => sig('short', b.t)), 15 * 60_000, breadth).map(Boolean)).toEqual([true, true, true, false]);
  });
});

describe('controlSignals', () => {
  const bars: Candle[] = Array.from({ length: 5000 }, (_, i) => ({ t: i * 3_600_000, o: 100, h: 101, l: 99, c: 100 + (i % 7), v: 1 }));
  const sigs: SignalCache = bars.map((b, i) => (i % 50 === 0 && i >= 100
    ? { direction: 'short', ref: b.c, stop: b.c * 1.02, target: b.c * 0.94, maxBars: 12, barTime: b.t, rationale: '', evidence: [] } as StrategySignal : null));
  test('as many entries as the strategy, at other bars, with the same direction and geometry; reproducible', () => {
    const c = controlSignals(bars, sigs, 100, 42);
    const real = sigs.filter(Boolean).length, got = c.filter(Boolean) as StrategySignal[];
    expect(got.length).toBeGreaterThan(real * 0.6);
    expect(got.length).toBeLessThan(real * 1.4);
    for (const s of got) {
      expect(s.direction).toBe('short');
      expect(s.stop / s.ref).toBeCloseTo(1.02, 9);
      expect(s.target / s.ref).toBeCloseTo(0.94, 9);
      expect(s.maxBars).toBe(12);
    }
    expect(controlSignals(bars, sigs, 100, 42)).toEqual(c);
    expect(controlSignals(bars, bars.map(() => null), 100, 42).every((x) => x === null)).toBe(true);
  });
});

// A synthetic market with a real, known edge: every 50 hours a marker bar (volume 999) is followed by a 5-hour rise of
// about 4%, then a slide back. Otherwise prices drift sideways. A strategy that buys the marker should be robust; one
// that buys the top (5 bars after the marker) should lose in both halves.
const H = 3_600_000;
function market(seed: number): Candle[] {
  const out: Candle[] = [];
  let p = 100;
  for (let i = 0; i < 6000; i++) {
    const k = i % 50, o = p;
    let c = o * (1 + 0.0015 * Math.sin(i * 0.7 + seed));
    if (k >= 11 && k <= 15) c = o * 1.008; // the rise after the marker at k = 10
    if (k >= 16 && k <= 20) c = o / 1.008; // and the slide back
    p = c;
    out.push({ t: i * H, o, h: Math.max(o, c) * 1.001, l: Math.min(o, c) * 0.999, c, v: k === 10 ? 999 : 10 + (i % 3) });
  }
  return out;
}
const def = (id: string, when: (b: Candle[]) => boolean): StrategyDef => ({
  id, version: '1', name: id, tf: '1h', description: '', regimes: [], direction: 'long', defaults: {}, grid: {}, minBars: 60,
  evaluate: (b) => { const x = b.at(-1)!; return when(b) ? { direction: 'long', ref: x.c, stop: x.c * 0.985, target: x.c * 1.03, maxBars: 8, barTime: x.t, rationale: '', evidence: [] } : null; },
});
const COINS = Array.from({ length: 10 }, (_, i) => `C${i}`);
const load = (a: string) => market(Number(a.slice(1)));

describe('deepEvaluate on a market with a known answer', () => {
  test('a real edge is robust: wins both halves, beats random entries, on every coin', () => {
    const r = deepEvaluate(def('marker', (b) => b.at(-1)!.v === 999), {}, {}, COINS, load);
    expect(r.coins).toBe(10);
    expect(r.halves[0].n).toBeGreaterThanOrEqual(DEEP_RULES.minTradesPerHalf);
    expect(r.halves[0].avgR).toBeGreaterThan(0.5);
    expect(r.halves[1].avgR).toBeGreaterThan(0.5);
    expect(r.edge[0]).toBeGreaterThan(0.3);
    expect(r.positiveCoins).toBe(10);
    expect(r.verdict).toBe('robust');
  });
  test('buying the top loses in both halves: negative', () => {
    const r = deepEvaluate(def('top', (b) => b.length > 6 && b.at(-6)!.v === 999), {}, {}, COINS, load);
    expect(r.halves[0].avgR).toBeLessThan(0);
    expect(r.halves[1].avgR).toBeLessThan(0);
    expect(r.verdict).toBe('negative');
  });
});

// How the verdict feeds the promotion, retirement and bet-size rules
const deep = (id: string, verdict: DeepResult['verdict'], params: Record<string, number> = { a: 1 }): DeepResult => ({
  id, tf: '1h', params, coins: 16, from: 0, to: 1, mid: 0.5, all: S(400, verdict === 'robust' ? 0.1 : -0.1), halves: [S(200, 0.1), S(200, 0.1)],
  control: [S(600, 0), S(600, 0)], edge: [0.1, 0.1], positiveCoins: 12, byCoin: {}, exits: {}, verdict, reason: `${verdict} test`, secs: 1,
});
const file = (rs: DeepResult[]): DeepFile => ({ ts: Date.now(), venue: 'futures', costs: {}, rules: DEEP_RULES, results: Object.fromEntries(rs.map((r) => [r.id, r])) });
let n = 0;
const shadow = (strategy: string, ret: number, k: number) => {
  for (let i = 0; i < k; i++) getDb().query("INSERT INTO shadow_trades (id, ts, strategy_id, status, ret, ret_fut) VALUES (?,?,?,'closed',?,?)").run(`d${n++}`, Date.now() - 3600_000, strategy, ret, ret);
};
const at = (id: string, stage: string, params: Record<string, number> = { a: 1 }, approved_by = 'A08-research (promotion, auto-apply on)') =>
  ({ id, stage, approved_at: Date.now() - 7 * 86_400_000, params, approved_by });
const walkForwardWins = (strategy: string) => {
  const bt = getDb().query("INSERT INTO backtests (id, ts, strategy_id, instrument, kind, result) VALUES (?,?,?,?,?,?)");
  for (const inst of ['a', 'b', 'c']) bt.run(`bt-${strategy}-${inst}`, Date.now(), strategy, inst, 'walkforward', JSON.stringify({ oos: { trades: 20, grossProfit: 300, grossLoss: 200 } }));
};

describe('the verdict in the rules', () => {
  beforeAll(() => {
    openDb(':memory:');
    setDeepEvidenceOverride(file([deep('good', 'robust'), deep('goodbutlosing', 'robust'), deep('bad', 'negative'), deep('badbutwinning', 'negative'), deep('mixed', 'mixed'),
      deep('comeback', 'robust')]));
    shadow('goodbutlosing', -0.004, DEEP_RULES_USE.vetoShadowTrades);
    shadow('badbutwinning', 0.006, PROMOTION_RULES.minTrades);
    walkForwardWins('badbutwinning');
  });
  afterAll(() => setDeepEvidenceOverride(undefined));

  test('robust goes live at once on the fast track; a losing forward record holds it back', () => {
    const [g, gl] = promotionStatus([at('good', 'research'), at('goodbutlosing', 'research')]);
    expect(g.path).toBe('fast');
    expect(g.ready).toBe(true);
    expect(gl.ready).toBe(false);
    expect(gl.why).toContain('held back');
  });
  test('negative never goes live; mixed needs the usual shadow record', () => {
    const [b, m] = promotionStatus([at('bad', 'research'), at('mixed', 'research')]);
    expect(b.path).toBe('blocked');
    expect(b.ready).toBe(false);
    expect(m.path).toBe('standard');
    expect(m.ready).toBe(false);
  });
  test('a live negative strategy is retired unless its shadow record clearly wins', () => {
    const [b, bw, g] = demotionStatus([at('bad', 'paper'), at('badbutwinning', 'paper'), at('good', 'paper')]);
    expect(b.demote).toBe(true);
    expect(b.reason).toContain('a year of history');
    expect(bw.demote).toBe(false);
    expect(g.demote).toBe(false);
  });
  test('a result for other parameters is ignored until it is re-run, and nothing goes live meanwhile', () => {
    const [p] = promotionStatus([at('good', 'research', { a: 2 })]);
    expect(p.path).toBe('pending');
    expect(p.ready).toBe(false);
    expect(p.deep).toBeNull();
  });
  test('a strategy whose history loses waits for the re-check after research re-tunes it (Dec 11-16)', () => {
    // a winning shadow record and walk-forward would pass the standard bar on their own
    expect(promotionStatus([at('badbutwinning', 'research')])[0].path).toBe('blocked');
    const [p] = promotionStatus([at('badbutwinning', 'research', { a: 2 })]);
    expect(p.path).toBe('pending');
    expect(p.ready).toBe(false);
    expect(p.why).toContain('re-check');
  });
  test('a strategy the year-long test has never measured still has the standard track', () => {
    const [p] = promotionStatus([at('unmeasured', 'research')]);
    expect(p.path).toBe('standard');
  });
  test('what you or the trade review switched off stays off, even with a robust history', () => {
    const [r, o] = promotionStatus([at('good', 'retired', { a: 1 }, 'review-v1'), at('good', 'research', { a: 1 }, 'operator')]);
    for (const x of [r, o]) { expect(x.path).toBe('blocked'); expect(x.ready).toBe(false); expect(x.why).toContain('only you'); }
    expect(r.why).toContain('trade review');
  });
  test('a robust strategy A08 retired needs fresh winning shadow trades to come back', () => {
    const [before] = promotionStatus([at('comeback', 'retired', { a: 1 }, 'A08-research (shadow record loses)')]);
    expect(before.path).toBe('fast');
    expect(before.ready).toBe(false);
    expect(before.why).toContain('new shadow trades');
    shadow('comeback', 0.006, DEEP_RULES_USE.vetoShadowTrades);
    expect(promotionStatus([at('comeback', 'retired', { a: 1 }, 'A08-research (shadow record loses)')])[0].ready).toBe(true);
    // a research-stage robust strategy needs no shadow record
    expect(promotionStatus([at('good', 'research')])[0].ready).toBe(true);
  });
  test('bet size: robust is never capped, negative is', () => {
    expect(evidenceSizeCap('good@1.0.0').cap).toBe(1);
    expect(evidenceSizeCap('bad@1.0.0').cap).toBe(EVIDENCE_RULES.cap);
  });
  test('bet size after research changes the parameters: an old "loses" keeps the cap, an old "wins" no longer lifts it', () => {
    const row = getDb().query("INSERT OR REPLACE INTO strategies (id, version, params, stage) VALUES (?, '1.0.1', ?, 'paper')");
    row.run('badbutwinning', JSON.stringify({ a: 2 }));
    row.run('good', JSON.stringify({ a: 2 }));
    try {
      const b = evidenceSizeCap('badbutwinning@1.0.1');
      expect(b.cap).toBe(EVIDENCE_RULES.cap);
      expect(b.reason).toContain('re-checking');
      // a winning shadow record alone would lift it: without the old result it is treated as unmeasured
      expect(evidenceSizeCap('good@1.0.1').reason ?? '').not.toContain('a year of history');
      // with the live parameters matching, the usual verdicts apply
      row.run('good', JSON.stringify({ a: 1 }));
      expect(evidenceSizeCap('good@1.0.1').cap).toBe(1);
    } finally { getDb().run("DELETE FROM strategies WHERE id IN ('badbutwinning', 'good')"); }
  });
});

test('stats', () => {
  const s = stats([1, -0.5, 2, -0.5]);
  expect(s.n).toBe(4);
  expect(s.avgR).toBeCloseTo(0.5, 9);
  expect(s.pf).toBeCloseTo(3, 9);
  expect(s.win).toBe(0.5);
});

describe('the daily history top-up', () => {
  const H = 3600_000, t = Date.UTC(2026, 11, 17, 8);
  const f = (fullAgoH: number | null, writtenAgoH: number, params = { a: 1 }): DeepFile =>
    ({ ...file([deep('s', 'robust', params)]), ts: t - writtenAgoH * H, ...(fullAgoH == null ? {} : { fullTs: t - fullAgoH * H }) });
  afterAll(() => setDeepEvidenceOverride(undefined));

  test('is due 24h after the last full run, even when a re-check wrote the file an hour ago', () => {
    const file = f(30, 1);
    setDeepEvidenceOverride(file);
    expect(refreshDue(file, [{ id: 's', params: { a: 1 } }], t, true).full).toBe(true);
  });
  test('is not due within 24h of a full run; a tuned strategy is re-checked instead', () => {
    const file = f(5, 1);
    setDeepEvidenceOverride(file);
    expect(refreshDue(file, [{ id: 's', params: { a: 1 } }], t, true)).toEqual({ full: false, stale: [] });
    expect(refreshDue(file, [{ id: 's', params: { a: 2 } }], t, true)).toEqual({ full: false, stale: ['s'] });
    // the history file is gone: rebuild it, whatever the clock says
    expect(refreshDue(file, [{ id: 's', params: { a: 2 } }], t, false).full).toBe(true);
  });
  test('a file written before full runs were tracked gets a full run straight away', () => {
    const file = f(null, 1);
    setDeepEvidenceOverride(file);
    expect(refreshDue(file, [{ id: 's', params: { a: 1 } }], t, true).full).toBe(true);
    expect(refreshDue(null, [], t, true).full).toBe(true);
  });
});
