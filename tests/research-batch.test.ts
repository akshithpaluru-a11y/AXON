// Faster research: many walk-forwards per cycle, but parameters change at most once per strategy per cooldown.
import { beforeAll, expect, test } from 'bun:test';
import { openDb, getDb } from '../server/core/db';
import { paramCooldownActive, PARAM_COOLDOWN_MS, RESEARCH_DUTY } from '../server/trading/research';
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
