// Dec 11: the system clock jumped back 122 days for ten minutes. Every rate limiter then owed 122 days of tokens, its
// over-long timer fired after 1 ms, and the spin wrote 3.3 GB of warnings to the log on a nearly full disk.
import { afterEach, expect, test } from 'bun:test';
import { appendFileSync, mkdtempSync, openSync, readFileSync, statSync, writeFileSync, closeSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sleep, MAX_TIMER_MS, TokenBucket } from '../server/core/util';
import { capLogFile, ownLogFile } from '../server/core/logcap';

const realNow = Date.now;
afterEach(() => { Date.now = realNow; });

test('sleep never asks for a timer longer than the maximum (or a negative one)', async () => {
  const orig = globalThis.setTimeout;
  const seen: number[] = [];
  globalThis.setTimeout = ((f: () => void, ms: number) => { seen.push(ms); return orig(f, 0); }) as any;
  try { await sleep(1e12); await sleep(-5); await sleep(NaN); } finally { globalThis.setTimeout = orig; }
  expect(seen).toEqual([MAX_TIMER_MS, 0, 0]);
});

test('a rate limiter keeps working when the wall clock jumps back 122 days', async () => {
  const b = new TokenBucket(20, 2);
  await b.take(); await b.take(); // burst used up
  const jumped = realNow() - 122 * 86_400_000;
  Date.now = () => jumped;
  const t0 = performance.now();
  for (let i = 0; i < 3; i++) await b.take(); // 3 tokens at 20/s: about 150 ms, not 122 days
  expect(performance.now() - t0).toBeLessThan(1000);
});

test('an oversized log keeps its last part from a line start, and append-mode writes land at the new end', () => {
  const dir = mkdtempSync(join(tmpdir(), 'axon-log-'));
  const path = join(dir, 'server.log');
  const line = (i: number) => `2026-12-11T00:00:00.000Z INFO  [t] line ${String(i).padStart(7, '0')} ${'x'.repeat(60)}\n`;
  let s = ''; for (let i = 0; i < 40_000; i++) s += line(i);
  writeFileSync(path, s);
  const writer = openSync(path, 'a'); // how launchd holds it
  expect(capLogFile(path, 10 * 1024 * 1024)).toBe(0); // under the cap: untouched
  const before = statSync(path).size;
  const cut = capLogFile(path, 1024 * 1024, 256 * 1024);
  expect(cut).toBeGreaterThan(before - 256 * 1024 - 1);
  writeSync(writer, 'after trim\n'); closeSync(writer);
  const out = readFileSync(path, 'utf8');
  expect(out.length).toBeLessThan(256 * 1024 + 200);
  expect(out.startsWith('2026-12-11T00:00:00.000Z INFO  [t] line ')).toBe(true); // whole lines only
  expect(out).toContain(line(39_999));
  expect(out).toContain('[log] log file passed 1 MB');
  expect(out.endsWith('after trim\n')).toBe(true); // no hole: the appender follows the new end
  expect(out.includes('\0')).toBe(false);
  appendFileSync(path, ''); // still a normal file
});

test('the log cap only touches the file that really is stdout', () => {
  const dir = mkdtempSync(join(tmpdir(), 'axon-log-'));
  writeFileSync(join(dir, 'server.log'), 'x');
  expect(ownLogFile(join(dir, 'server.log'))).toBeNull();
  expect(ownLogFile(join(dir, 'missing.log'))).toBeNull();
});

test('a research rest written while the clock ran ahead is cut back to at most 6 hours', async () => {
  const { openDb, setSetting } = await import('../server/core/db');
  const { researchRestUntil, MAX_REST_MS } = await import('../server/trading/research');
  openDb(':memory:');
  setSetting('research_rest_until', realNow() + 30 * 86_400_000);
  expect(researchRestUntil()).toBeLessThanOrEqual(realNow() + MAX_REST_MS + 1000);
});
