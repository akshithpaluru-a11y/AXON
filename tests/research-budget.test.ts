// Background research must rest after every sandbox job in proportion to how long the job took (RESEARCH_DUTY).
import { expect, test } from 'bun:test';
import { runResearch, researchRestUntil, researchStats, RESEARCH_DUTY } from '../server/trading/research';
import { $ } from 'bun';

test('a research job sets a rest period of about d·(1/duty − 1)', async () => {
  const bars = Array.from({ length: 600 }, (_, i) => { const c = 100 + Math.sin(i / 9) * 2; return { t: i * 300_000, o: c, h: c + 0.5, l: c - 0.5, c, v: 10 + (i % 13) }; });
  const before = Date.now();
  const t0 = performance.now();
  await runResearch({ kind: 'backtest', bars, strategyId: 'breakout_volume' }, 60_000);
  const d = performance.now() - t0;
  const rest = researchRestUntil() - before;
  expect(RESEARCH_DUTY).toBeGreaterThan(0);
  expect(RESEARCH_DUTY).toBeLessThan(0.25);
  expect(rest).toBeGreaterThanOrEqual(d * (1 / RESEARCH_DUTY - 1) - 50);
  expect(rest).toBeLessThanOrEqual(d / RESEARCH_DUTY + 1000);
});

test('the rest period is saved and read back, so a restarted process keeps resting', async () => {
  const { openDb, getSetting, setSetting } = await import('../server/core/db');
  openDb(':memory:');
  const bars = Array.from({ length: 600 }, (_, i) => { const c = 100 + Math.cos(i / 7) * 2; return { t: i * 300_000, o: c, h: c + 0.5, l: c - 0.5, c, v: 10 + (i % 11) }; });
  await runResearch({ kind: 'backtest', bars, strategyId: 'breakout_volume' }, 60_000);
  expect(getSetting<number>('research_rest_until', 0)).toBeGreaterThan(Date.now());
  // what a fresh process would see: a later deadline written by the previous process wins
  const later = Date.now() + 3600_000;
  setSetting('research_rest_until', later);
  expect(researchRestUntil()).toBeGreaterThanOrEqual(later);
});

test('a new job never shortens a longer rest saved by an earlier process', async () => {
  const { setSetting, getSetting } = await import('../server/core/db');
  const far = Date.now() + 2 * 3600_000;
  setSetting('research_rest_until', far);
  const bars = Array.from({ length: 600 }, (_, i) => { const c = 100 + Math.sin(i / 5) * 2; return { t: i * 300_000, o: c, h: c + 0.5, l: c - 0.5, c, v: 10 + (i % 9) }; });
  await runResearch({ kind: 'backtest', bars, strategyId: 'breakout_volume' }, 60_000);
  expect(getSetting<number>('research_rest_until', 0)).toBeGreaterThanOrEqual(far);
});

// Bun leaks one open file (a kernel event queue) per terminated Worker; one fresh worker per job ran the server out of
// file descriptors after ~10 hours. Jobs must reuse the sandbox workers instead.
test('sandbox workers are reused across jobs, so open files stay flat', async () => {
  const bars = Array.from({ length: 400 }, (_, i) => { const c = 100 + Math.sin(i / 6) * 2; return { t: i * 300_000, o: c, h: c + 0.5, l: c - 0.5, c, v: 10 + (i % 7) }; });
  const kqueues = async () => Number((await $`lsof -p ${process.pid}`.nothrow().quiet().text()).split('\n').filter((l) => l.includes('KQUEUE')).length);
  await runResearch({ kind: 'backtest', bars, strategyId: 'breakout_volume' }, 60_000);
  const spawned = researchStats.spawned, files = await kqueues();
  for (let i = 0; i < 25; i++) await runResearch({ kind: 'backtest', bars, strategyId: 'breakout_volume' }, 60_000);
  // a failing job (unknown strategy) is caught inside the worker, which stays healthy and is reused too
  // (awaited with .then: bun's expect().rejects does not deliver Worker messages while it waits)
  expect(await runResearch({ kind: 'backtest', bars, strategyId: 'no_such_strategy' }, 60_000).then(() => 'resolved', (e: Error) => e.message)).toContain('unknown strategy');
  await runResearch({ kind: 'backtest', bars, strategyId: 'breakout_volume' }, 60_000);
  expect(researchStats.spawned).toBe(spawned);
  if (process.platform === 'darwin') expect(await kqueues()).toBeLessThanOrEqual(files + 1);
  // two jobs at once use two workers; both go back to the pool
  await Promise.all([1, 2].map(() => runResearch({ kind: 'backtest', bars, strategyId: 'breakout_volume' }, 60_000)));
  expect(researchStats.spawned).toBeLessThanOrEqual(spawned + 1);
}, 60_000); // lsof is slow
