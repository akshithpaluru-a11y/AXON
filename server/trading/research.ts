// Research orchestration: runs backtests / walk-forward in an isolated Worker (no network, no credentials),
// persists results, and manages the strategy registry + human-approved parameter proposals.
import type { Candle } from '../../shared/types';
import { getDb, audit, j, pj, getSetting, setSetting } from '../core/db';
import { now, sha, uid } from '../core/util';
import { STRATEGIES, strategyById } from './strategies';
import { DEFAULT_BT, type BtConfig } from './backtest';

export interface ResearchJob { kind: 'backtest' | 'walkforward'; bars: Candle[]; strategyId: string; params?: Record<string, number>; folds?: number; cfg?: Partial<BtConfig> }

let running = 0;
export const researchStats = { runs: 0, failures: 0, lastMs: 0, maxConcurrent: 2, spawned: 0 };

/** Sandbox workers are reused across jobs. Bun 1.3 leaks one kernel event queue (an open file) per terminated Worker:
 *  spawning a fresh worker per job, about 1,000 an hour, ran the server into the 10,240 open-file limit after ~10 hours
 *  (EMFILE, then a Bun segfault). A worker is now terminated only when a job times out or the worker itself fails, or
 *  after RECYCLE_AFTER jobs so any heap growth inside it stays bounded (a few leaked files a day at most). */
export const RECYCLE_AFTER = 2000;
const WORKER_URL = new URL('./research-worker.ts', import.meta.url).href;
type BunWorker = Worker & { ref(): void; unref(): void }; // Bun's Worker has ref/unref; the DOM typings do not
interface Slot { w: BunWorker; jobs: number }
const idle: Slot[] = [];
function acquire(): Slot {
  const s = idle.pop();
  if (s) { s.w.ref(); return s; }
  researchStats.spawned++;
  return { w: new Worker(WORKER_URL) as BunWorker, jobs: 0 };
}
function release(s: Slot) {
  s.w.onmessage = null; s.w.onerror = null;
  if (++s.jobs >= RECYCLE_AFTER || idle.length >= researchStats.maxConcurrent) { s.w.terminate(); return; }
  s.w.unref(); // an idle worker must not keep a script or test run alive
  idle.push(s);
}

/** Background research may use at most this share of wall time: a job that took d ms is followed by d·(1/duty − 1) ms
 *  without background research. User-requested runs and trade reviews still run (and count). On a slow or throttled
 *  machine jobs take longer, so research slows itself down instead of starving the live bot of CPU. 20% of one core on
 *  the always-on Mac (the sandbox is its own thread); set AXON_RESEARCH_DUTY lower on a small shared-CPU host. */
export const RESEARCH_DUTY = Math.min(0.24, Math.max(0.01, Number(process.env.AXON_RESEARCH_DUTY ?? 0.2) || 0.2));

/** Research parameter changes are at most this frequent per strategy. With a full sweep every hour or so, the coins of
 *  one strategy would otherwise take turns overwriting each other's best parameters several times a day. */
export const PARAM_COOLDOWN_MS = 12 * 3_600_000;
export function paramCooldownActive(strategyId: string, t = now()): boolean {
  // from the decision too, so a suggestion turned down after waiting a while isn't raised again within the hour
  return !!getDb().query("SELECT 1 FROM proposals WHERE strategy_id=? AND kind='params_update' AND MAX(ts, COALESCE(decided_at, 0)) > ? LIMIT 1").get(strategyId, t - PARAM_COOLDOWN_MS);
}
// Kept in settings too, so the budget survives restarts (deploys, crashes, or a host that stops the machine).
let restUntil = 0;
/** A rest longer than this was written while the system clock ran ahead; it is cut back so research does not stop for
 *  weeks once the clock is corrected. A real rest is at most a few times a 5-minute job. */
export const MAX_REST_MS = 6 * 3_600_000;
export function researchRestUntil(): number {
  try { restUntil = Math.max(restUntil, getSetting<number>('research_rest_until', 0)); } catch { /* no database (tests) */ }
  return (restUntil = Math.min(restUntil, now() + MAX_REST_MS));
}

export function runResearch(job: ResearchJob, timeoutMs = 5 * 60_000): Promise<any> {
  if (running >= researchStats.maxConcurrent) return Promise.reject(new Error('research sandbox busy (max 2 concurrent jobs)'));
  running++;
  const t0 = performance.now();
  const slot = acquire();
  const w = slot.w;
  return new Promise((resolve, reject) => {
    // a timed-out or crashed worker may be mid-job or broken: it is terminated, never reused
    const timer = setTimeout(() => { w.onmessage = null; w.onerror = null; w.terminate(); researchStats.failures++; reject(new Error(`research job timed out after ${timeoutMs}ms`)); }, timeoutMs);
    w.onmessage = (e: MessageEvent) => {
      clearTimeout(timer); release(slot);
      if (e.data.ok) { researchStats.runs++; researchStats.lastMs = e.data.ms; resolve(e.data.result); }
      else { researchStats.failures++; reject(new Error(e.data.error)); } // the worker caught the error itself and is fine
    };
    w.onerror = (e) => { clearTimeout(timer); w.onmessage = null; w.onerror = null; w.terminate(); researchStats.failures++; reject(new Error(e.message)); };
    w.postMessage(job);
  }).finally(() => {
    running--;
    const d = performance.now() - t0;
    // merge with the saved deadline: a fresh process starts at 0 and must never shorten an earlier process's rest
    restUntil = Math.max(researchRestUntil(), now() + d * (1 / RESEARCH_DUTY - 1));
    try { setSetting('research_rest_until', restUntil); } catch { /* no database (tests) */ }
  });
}

export function saveBacktest(strategyId: string, params: unknown, instrument: string, tf: string, bars: Candle[], kind: string, result: unknown, cfg: BtConfig = DEFAULT_BT) {
  const id = uid('bt');
  getDb().query('INSERT INTO backtests (id, ts, strategy_id, params, instrument, tf, from_ts, to_ts, kind, result, config_hash) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, now(), strategyId, j(params), instrument, tf, bars[0]?.t ?? null, bars.at(-1)?.t ?? null, kind, j(result), sha(j({ cfg, params, strategyId, n: bars.length })).slice(0, 16));
  return id;
}

/** Seed the strategy registry. Default config approves the built-in strategies for PAPER only. */
export function seedStrategies() {
  const db = getDb();
  const ins = db.query(`INSERT OR IGNORE INTO strategies (id, version, name, description, params, stage, approved_modes, approved_by, approved_at, regimes, tf, updated_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
  // A strategy seeds as paper-approved unless it declares seedStage 'research' (higher-timeframe variants that have not
  // passed the walk-forward gate yet). INSERT OR IGNORE: a stage the registry already holds is never overwritten here.
  for (const s of STRATEGIES) {
    const stage = s.seedStage ?? 'paper';
    ins.run(s.id, s.version, s.name, s.description, j(s.defaults), stage, j(stage === 'paper' ? ['paper'] : []), stage === 'paper' ? 'default-config' : '', now(), j(s.regimes), s.tf, now());
  }
}

export interface StrategyRow { id: string; version: string; name: string; description: string; params: Record<string, number>; stage: string; approved_modes: string[]; approved_by: string; approved_at: number; regimes: string[]; tf: string }

export function listStrategies(): StrategyRow[] {
  return (getDb().query('SELECT * FROM strategies ORDER BY id').all() as any[]).map((r) => ({ ...r, params: pj(r.params), approved_modes: pj(r.approved_modes) ?? [], regimes: pj(r.regimes) ?? [] }));
}
export const paperApproved = (s: StrategyRow) => s.stage !== 'retired' && s.approved_modes.includes('paper') && strategyById.has(s.id);

/** May research change this strategy's parameters by itself (with auto-apply on)? Not while it trades. The evidence is one
 *  coin's walk-forward, but the parameters apply to every coin: with 40 coins tested, some coin clears the bar by luck
 *  most days. From Dec 9 to Dec 22 2026 nine strategies that don't trade were re-tuned 20 or more times this way, some
 *  back and forth between the same two settings. A trading strategy's parameters were tested over two years on all coins
 *  (deep-evidence.ts, scripts/exit-test.ts), so there a one-coin result only makes a suggestion, which waits on the BOT page. */
export const selfTunes = (s: StrategyRow) => !paperApproved(s);

export function setStrategyStage(id: string, stage: 'paper' | 'research' | 'retired', actor: string) {
  const modes = stage === 'paper' ? ['paper'] : [];
  const r = getDb().query('UPDATE strategies SET stage=?, approved_modes=?, approved_by=?, approved_at=?, updated_at=? WHERE id=?').run(stage, j(modes), actor, now(), now(), id);
  if (!r.changes) throw new Error('unknown strategy');
  audit(actor, 'strategy_stage', { id, stage });
}

export function createProposal(agent: string, strategyId: string, kind: string, params: unknown, evidence: unknown) {
  const db = getDb();
  const dup = db.query(`SELECT id FROM proposals WHERE strategy_id=? AND status='pending' AND params=?`).get(strategyId, j(params));
  if (dup) return null;
  const id = uid('pr');
  db.query('INSERT INTO proposals (id, ts, agent, strategy_id, kind, params, evidence, status) VALUES (?,?,?,?,?,?,?,?)').run(id, now(), agent, strategyId, kind, j(params), j(evidence), 'pending');
  return id;
}

/** The newest proposals, plus every one still waiting however old it is: strategies that tune themselves add about 18 a
 *  day, which would push a waiting one off the page while the duplicate check above kept it from being raised again. */
export function listProposals(limit = 50) {
  return (getDb().query("SELECT * FROM proposals WHERE status='pending' OR id IN (SELECT id FROM proposals ORDER BY ts DESC LIMIT ?) ORDER BY ts DESC").all(limit) as any[]).map((r) => ({ ...r, params: pj(r.params), evidence: pj(r.evidence) }));
}

/** Human decision on a proposal. Approval updates strategy params and bumps the patch version. */
export function decideProposal(id: string, approve: boolean, actor: string, note = '') {
  const db = getDb();
  const p = db.query('SELECT * FROM proposals WHERE id=?').get(id) as any;
  if (!p) throw new Error('unknown proposal');
  if (p.status !== 'pending') throw new Error(`proposal already ${p.status}`);
  db.transaction(() => {
    db.query('UPDATE proposals SET status=?, decided_at=?, decided_by=?, note=? WHERE id=?').run(approve ? 'approved' : 'rejected', now(), actor, note, id);
    if (approve) {
      const s = db.query('SELECT version FROM strategies WHERE id=?').get(p.strategy_id) as { version: string };
      const [a, b, c] = s.version.split('.').map(Number);
      db.query('UPDATE strategies SET params=?, version=?, updated_at=? WHERE id=?').run(p.params, `${a}.${b}.${c + 1}`, now(), p.strategy_id);
    }
  })();
  audit(actor, approve ? 'proposal_approved' : 'proposal_rejected', { id, strategy: p.strategy_id, note });
}

/** Apply a research proposal at once if auto-apply is on and the strategy may tune itself; otherwise leave it waiting. */
export function autoDecide(proposal: string | null, strategyId: string, auto: boolean, actor: string, note: string): boolean {
  if (!proposal || !auto) return false;
  // read now, not when the walk-forward began: it runs for minutes, and the strategy may have started trading meanwhile
  const s = listStrategies().find((x) => x.id === strategyId);
  if (!s || !selfTunes(s)) return false;
  decideProposal(proposal, true, `${actor} (auto-apply on)`, note);
  return true;
}
