// Keeps the long-history evidence current without ever blocking the server: once a day it tops up data/history.db and
// re-runs every strategy's deep check; when research changes a strategy's parameters it re-checks just that one. Both
// run as a niced child process (scripts/), so a minutes-long replay never stalls the live order books.
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Subprocess } from 'bun';
import { log, now } from '../core/util';
import { readDeepEvidence, staleDeep, type DeepFile } from './deep-evidence';
import { historyAvailable } from './history';

const ROOT = join(import.meta.dir, '..', '..');
const LOG = join(ROOT, 'data', 'deep-refresh.log');
// recheckMaxMs: a re-check of a few strategies takes seconds to a few minutes; one still running after this is stuck,
// and while it runs nothing else is re-checked, so a strategy whose parameters changed would wait forever. Full
// refreshes get no limit: topping up history takes up to an hour a day and a rebuild from nothing took ~4h (Dec 17),
// and stopping one half way leaves history.db half filled. fetch-history.ts times out each request instead.
export const DEEP_REFRESH = { fullEveryMs: 24 * 3600_000, retryAfterMs: 30 * 60_000, recheckMaxMs: 30 * 60_000 };
let running: Subprocess | null = null;
let lastStart = 0;

type Strat = { id: string; params?: Record<string, number> | null };

/** What is due: a full refresh when the history file is missing or 24h after the last full one (not after the last re-check: research re-checks a tuned
 *  strategy every hour or so, and keying off the file's write time stopped the history top-up for days), else a
 *  re-check of the strategies whose parameters changed. */
export function refreshDue(f: DeepFile | null, strategies: Strat[], t: number, hasHistory = historyAvailable()): { full: boolean; stale: string[] } {
  // no history file (it went missing on Dec 17): a full refresh rebuilds it; a re-check alone would just fail
  const full = !f || !hasHistory || t - (f.fullTs ?? 0) >= DEEP_REFRESH.fullEveryMs;
  return { full, stale: full ? [] : staleDeep(strategies) };
}

/** Start a refresh if one is due. Returns what it started, or why it did not. */
export function maybeRefreshDeep(strategies: Strat[], t = now()): string {
  if (process.env.AXON_DEEP_REFRESH === 'off') return 'off';
  if (running) return 'running';
  if (t - lastStart < DEEP_REFRESH.retryAfterMs) return 'waiting';
  const { full, stale } = refreshDue(readDeepEvidence(), strategies, t);
  if (!full && !stale.length) return 'fresh';
  const bun = process.execPath;
  const cmd = full ? `"${bun}" scripts/fetch-history.ts && "${bun}" scripts/deep-evidence.ts` : `"${bun}" scripts/deep-evidence.ts --only ${stale.join(',')}`;
  lastStart = t;
  const what = full ? 'full refresh (history top-up and every strategy)' : `re-check ${stale.join(', ')} (parameters changed)`;
  appendFileSync(LOG, `\n=== ${new Date(t).toISOString()} ${what}\n`);
  // a re-check runs in its own process group, so the time limit can stop the shell, the script and its --worker children
  running = Bun.spawn(['nice', '-n', '15', 'sh', '-c', `${cmd} >> "${LOG}" 2>&1`], { cwd: ROOT, stdout: 'ignore', stderr: 'ignore', detached: !full });
  log('info', 'research', `long-history evidence: ${what}`);
  const child = running;
  const watchdog = full ? null : setTimeout(() => {
    log('warn', 'research', `long-history evidence: ${what} still running after ${DEEP_REFRESH.recheckMaxMs / 60_000} min; stopping it`);
    try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill('SIGTERM'); }
  }, DEEP_REFRESH.recheckMaxMs);
  void running.exited.then((code) => {
    if (watchdog) clearTimeout(watchdog);
    running = null;
    log(code === 0 ? 'info' : 'warn', 'research', `long-history evidence ${code === 0 ? 'refreshed' : `refresh failed (exit ${code}); see data/deep-refresh.log`}`);
  });
  return what;
}
