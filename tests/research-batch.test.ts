// Faster research: many walk-forwards per cycle, but parameters change at most once per strategy per cooldown.
import { beforeAll, expect, test } from 'bun:test';
import { openDb, getDb } from '../server/core/db';
import { autoDecide, createProposal, decideProposal, listProposals, listStrategies, paramCooldownActive, setStrategyStage, PARAM_COOLDOWN_MS, RESEARCH_DUTY } from '../server/trading/research';
import { RESEARCH_BATCH_MS, RESEARCH_RETEST_MS, A08 } from '../server/agents/trading-agents';

beforeAll(() => { openDb(':memory:'); });

test('a recent parameter proposal puts the strategy in cooldown; an old one, or another strategy, does not', () => {
  const t = 1_900_000_000_000;
  const ins = getDb().query("INSERT INTO proposals (id, ts, agent, strategy_id, kind, params, evidence, status) VALUES (?,?,'A08',?,?,'{}','{}','approved')");
  ins.run('p1', t - PARAM_COOLDOWN_MS + 60_000, 'alpha', 'params_update');
  ins.run('p2', t - PARAM_COOLDOWN_MS - 60_000, 'beta', 'params_update');
  ins.run('p3', t - 60_000, 'gamma', 'promotion');
  expect(paramCooldownActive('alpha', t)).toBe(true);
  expect(paramCooldownActive('beta', t)).toBe(false);
  expect(paramCooldownActive('gamma', t)).toBe(false); // only parameter changes count
  expect(paramCooldownActive('delta', t)).toBe(false);
});

test('a batch fits inside the research agent cycle and its timeout, under a bounded CPU budget', () => {
  expect(RESEARCH_BATCH_MS).toBeLessThan(A08.cfg.intervalMs!);
  expect(RESEARCH_BATCH_MS).toBeLessThanOrEqual(A08.def.timeoutMs / 2); // room for one slow history fetch after the budget
  expect(RESEARCH_DUTY).toBeGreaterThan(0);
  expect(RESEARCH_DUTY).toBeLessThan(0.25);
  expect(RESEARCH_RETEST_MS).toBeGreaterThanOrEqual(A08.cfg.intervalMs!); // a pair is never re-tested in back-to-back cycles
});

test('one coin\'s result re-tunes a strategy that does not trade; for one that trades it waits for approval', () => {
  const ins = getDb().query("INSERT OR REPLACE INTO strategies (id, version, name, description, params, stage, approved_modes, regimes, tf, updated_at) VALUES (?,'1.0.0','','','{\"rr\":6}','research','[]','[]','1h',0)");
  for (const id of ['breakout_week', 'mean_reversion_bb_short_1h']) ins.run(id);
  setStrategyStage('breakout_week', 'paper', 'test');
  const row = (id: string) => listStrategies().find((s) => s.id === id)!;
  const propose = (id: string) => createProposal('A08-research', id, 'params_update', { rr: 3 }, { asset: 'SOL' })!;
  const live = propose('breakout_week'), idle = propose('mean_reversion_bb_short_1h');
  expect(autoDecide(live, 'breakout_week', true, 'A08-research', 'x')).toBe(false);
  expect(row('breakout_week').params).toEqual({ rr: 6 });
  expect(listProposals().find((p) => p.id === live)?.status).toBe('pending');
  expect(autoDecide(idle, 'mean_reversion_bb_short_1h', false, 'A08-research', 'x')).toBe(false); // auto-apply off
  expect(autoDecide(idle, 'mean_reversion_bb_short_1h', true, 'A08-research', 'x')).toBe(true);
  expect(row('mean_reversion_bb_short_1h').params).toEqual({ rr: 3 });
  expect(listProposals().find((p) => p.id === idle)?.decided_by).toBe('A08-research (auto-apply on)');
});

test('a suggestion waiting for approval stays listed however many newer ones there are; one turned down is not raised again at once', () => {
  const t = Date.now(), db = getDb();
  const ins = db.query("INSERT INTO proposals (id, ts, agent, strategy_id, kind, params, evidence, status) VALUES (?,?,'A08',?,'params_update',?,'{}',?)");
  ins.run('old', t - 30 * 86_400_000, 'momentum_24h', '{"rr":2}', 'pending');
  for (let i = 0; i < 60; i++) ins.run(`n${i}`, t - i * 1000, 'idle', `{"i":${i}}`, 'approved');
  const got = listProposals(50);
  expect(got.some((p) => p.id === 'old')).toBe(true);
  expect(got.length).toBeLessThanOrEqual(50 + got.filter((p) => p.status === 'pending').length);
  expect(paramCooldownActive('momentum_24h')).toBe(false);
  decideProposal('old', false, 'operator');
  expect(paramCooldownActive('momentum_24h')).toBe(true);
});
