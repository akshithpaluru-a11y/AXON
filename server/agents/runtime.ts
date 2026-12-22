// Agent runtime: real job lifecycle (scheduled or event-driven), persisted job records, heartbeats, timeouts,
// pause/resume, configurable cadence and monitored assets. Status shown in the UI is read from here; nothing
// is simulated. Agents have an explicit tool allow-list; no agent holds exchange credentials.
import { getDb, j, audit, getSetting, setSetting } from '../core/db';
import { Bus, isDemo, log, now, uid } from '../core/util';
import { ASSET_IDS } from '../core/registry';

export type AgentStatus = 'idle' | 'running' | 'paused' | 'blocked' | 'error' | 'disabled';

export interface JobResult { summary: string; outputs?: Record<string, unknown>; signals?: number }

export interface AgentDef {
  id: string;
  name: string;
  role: string;
  kind: 'deterministic' | 'llm' | 'hybrid';
  tools: string[];
  dataSources: string[];
  intervalMs: number | null;          // null = event-driven only
  timeoutMs: number;
  canTrade: boolean;                  // only the execution agent may reach the paper engine
  blockedReason?: () => string | null;
  run?: (ctx: AgentCtx) => Promise<JobResult>;
}

export interface AgentCtx { agent: AgentRuntime; assets: string[]; task: string }

export interface AgentConfig { intervalMs: number | null; assets: string[]; paused: boolean; permittedStrategies?: string[] }

/** Job records are a log: if writing one fails (for example the disk is full), warn and carry on instead of letting the
 *  error escape the scheduler as an unhandled rejection, which would exit the process and crash-loop it under launchd. */
let recordWarnedAt = 0;
function record(write: () => unknown) {
  try { write(); } catch (e) {
    if (now() - recordWarnedAt > 60_000) { recordWarnedAt = now(); log('warn', 'runtime', `job record not saved: ${(e as Error).message}`); }
  }
}

export class AgentRuntime {
  status: AgentStatus = 'idle';
  activeTask: string | null = null;
  lastTask: { task: string; summary: string; at: number; ok: boolean } | null = null;
  lastHeartbeat = now();
  runs = 0; errors = 0; signals = 0;
  durations: number[] = [];
  errorLog: { ts: number; error: string }[] = [];
  cpuMs = 0;
  private _cfg: AgentConfig | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  constructor(public def: AgentDef) {}
  /** Loaded lazily: agents register at import time, before the database is opened. */
  get cfg(): AgentConfig {
    if (!this._cfg) {
      const saved = getSetting<Partial<AgentConfig>>(`agent_cfg_${this.def.id}`, {});
      this._cfg = { intervalMs: this.def.intervalMs, assets: ASSET_IDS, paused: false, ...saved };
    }
    return this._cfg;
  }
  set cfg(v: AgentConfig) { this._cfg = v; }

  get avgMs() { return this.durations.length ? this.durations.reduce((a, b) => a + b, 0) / this.durations.length : null; }

  snapshot() {
    const blocked = this.def.blockedReason?.() ?? null;
    return {
      id: this.def.id, name: this.def.name, role: this.def.role, kind: this.def.kind, tools: this.def.tools, dataSources: this.def.dataSources,
      status: blocked ? 'blocked' : this.cfg.paused ? 'paused' : this.status, blockedReason: blocked,
      activeTask: this.activeTask, lastTask: this.lastTask, lastHeartbeat: this.lastHeartbeat,
      runs: this.runs, errors: this.errors, signals: this.signals, avgMs: this.avgMs, p95Ms: this.p95(), cpuMs: Math.round(this.cpuMs),
      errorLog: this.errorLog.slice(-10), cfg: this.cfg, canTrade: this.def.canTrade && !isDemo(),
    };
  }
  private p95() { if (!this.durations.length) return null; const s = [...this.durations].sort((a, b) => a - b); return s[Math.floor(s.length * 0.95)] ?? s.at(-1)!; }

  /** Execute a job with timeout and full persistence. Used by schedules and by event-driven callers. */
  async job<T extends JobResult>(task: string, fn: (ctx: AgentCtx) => Promise<T>): Promise<T | null> {
    if (this.cfg.paused || this.def.blockedReason?.()) return null;
    const id = uid('j');
    const t0 = performance.now();
    const started = now();
    this.status = 'running';
    this.activeTask = task;
    this.lastHeartbeat = started;
    const db = getDb();
    record(() => db.query('INSERT INTO agent_jobs (id, agent, started_at, status, task) VALUES (?,?,?,?,?)').run(id, this.def.id, started, 'running', task));
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const res = await Promise.race([
        fn({ agent: this, assets: this.cfg.assets, task }),
        new Promise<never>((_, rej) => { timeout = setTimeout(() => rej(new Error(`timeout after ${this.def.timeoutMs}ms`)), this.def.timeoutMs); }),
      ]);
      const ms = performance.now() - t0;
      this.track(ms);
      this.runs++;
      this.signals += res.signals ?? 0;
      this.lastTask = { task, summary: res.summary, at: now(), ok: true };
      record(() => db.query('UPDATE agent_jobs SET ended_at=?, status=?, summary=?, duration_ms=?, outputs=? WHERE id=?').run(now(), 'ok', res.summary, ms, j(res.outputs ?? null), id));
      agentBus.emit('job', { agent: this.def.id, task, ok: true, summary: res.summary, ms, ts: now() });
      this.status = 'idle';
      return res;
    } catch (e) {
      const ms = performance.now() - t0;
      const msg = (e as Error).message;
      this.track(ms);
      this.errors++;
      this.errorLog.push({ ts: now(), error: msg });
      if (this.errorLog.length > 50) this.errorLog.shift();
      this.lastTask = { task, summary: `error: ${msg}`, at: now(), ok: false };
      record(() => db.query('UPDATE agent_jobs SET ended_at=?, status=?, error=?, duration_ms=? WHERE id=?').run(now(), 'error', msg, ms, id));
      agentBus.emit('job', { agent: this.def.id, task, ok: false, summary: msg, ms, ts: now() });
      log('warn', this.def.id, `${task}: ${msg}`);
      this.status = 'error';
      return null;
    } finally {
      clearTimeout(timeout);
      this.activeTask = null;
      this.lastHeartbeat = now();
    }
  }

  private track(ms: number) { this.durations.push(ms); if (this.durations.length > 200) this.durations.shift(); this.cpuMs += ms; }

  start() {
    if (!this.def.run || this.cfg.intervalMs === null) return;
    const loop = async () => {
      if (!this.cfg.paused) await this.job('scheduled scan', this.def.run!);
      this.timer = setTimeout(loop, this.cfg.intervalMs ?? 60_000);
    };
    this.timer = setTimeout(loop, 1000 + Math.random() * 2000);
  }
  stop() { if (this.timer) clearTimeout(this.timer); }

  configure(patch: Partial<AgentConfig>, actor: string) {
    if (patch.intervalMs !== undefined && patch.intervalMs !== null && (patch.intervalMs < 5000 || patch.intervalMs > 3600_000)) throw new Error('interval must be 5s..1h');
    if (patch.assets && !patch.assets.every((a) => ASSET_IDS.includes(a))) throw new Error('unknown asset in list');
    this.cfg = { ...this.cfg, ...patch };
    setSetting(`agent_cfg_${this.def.id}`, this.cfg);
    audit(actor, 'agent_configure', { agent: this.def.id, patch });
    if (patch.intervalMs !== undefined) { this.stop(); this.start(); }
  }
}

export const agentBus = new Bus<{ job: { agent: string; task: string; ok: boolean; summary: string; ms: number; ts: number } }>();
export const agents = new Map<string, AgentRuntime>();
export function register(def: AgentDef) { const a = new AgentRuntime(def); agents.set(def.id, a); return a; }
