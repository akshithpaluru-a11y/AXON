// Background research must rest after every sandbox job in proportion to how long the job took (RESEARCH_DUTY).
import { expect, test } from 'bun:test';
import { runResearch, researchRestUntil, RESEARCH_DUTY } from '../server/trading/research';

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
