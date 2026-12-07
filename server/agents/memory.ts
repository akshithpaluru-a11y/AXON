// Persistent institutional memory. Each record has timestamp, source, asset, responsible agent, confidence,
// evidence, market conditions and (later) the observed outcome. `kind` separates observed facts from
// computed values and from inferences/opinions; inferences are never promoted to facts automatically.
import { getDb, j, pj } from '../core/db';
import { now, uid } from '../core/util';

export type ObsKind = 'fact' | 'computed' | 'inference' | 'opinion' | 'incident' | 'decision';

export interface Observation {
  id?: string; ts?: number; kind: ObsKind; source: string; asset?: string | null; agent: string;
  confidence?: number | null; content: string; evidence?: unknown; conditions?: unknown; ref?: string; features?: number[] | null;
}

export function remember(o: Observation): string {
  const id = o.id ?? uid('m');
  const db = getDb();
  db.query(`INSERT OR IGNORE INTO observations (id, ts, kind, source, asset, agent, confidence, content, evidence, conditions, verified, ref, features)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, o.ts ?? now(), o.kind, o.source, o.asset ?? null, o.agent, o.confidence ?? null, o.content,
    j(o.evidence), j(o.conditions), o.kind === 'fact' || o.kind === 'computed' ? 1 : 0, o.ref ?? null, o.features ? j(o.features) : null);
  db.query('INSERT INTO observations_fts (id, content, asset, agent) VALUES (?,?,?,?)').run(id, o.content, o.asset ?? '', o.agent);
  return id;
}

export function recordOutcome(id: string, outcome: unknown) {
  getDb().query('UPDATE observations SET outcome=? WHERE id=?').run(j(outcome), id);
}

export function searchMemory(q: string, opts: { asset?: string; kind?: string; limit?: number } = {}) {
  const db = getDb();
  const limit = Math.min(200, opts.limit ?? 50);
  const clean = q.replace(/[^\p{L}\p{N}\s]/gu, ' ').trim().split(/\s+/).filter(Boolean).map((w) => `"${w}"`).join(' ');
  const rows = clean
    ? db.query(`SELECT o.* FROM observations_fts f JOIN observations o ON o.id = f.id WHERE observations_fts MATCH ? ${opts.asset ? 'AND o.asset = ?' : ''} ORDER BY o.ts DESC LIMIT ?`)
        .all(...([clean, ...(opts.asset ? [opts.asset] : []), limit] as any[]))
    : db.query(`SELECT * FROM observations ${opts.asset ? 'WHERE asset = ?' : ''} ORDER BY ts DESC LIMIT ?`).all(...([...(opts.asset ? [opts.asset] : []), limit] as any[]));
  return (rows as any[]).filter((r) => !opts.kind || r.kind === opts.kind).map(hydrate);
}

function hydrate(r: any) {
  return { ...r, evidence: pj(r.evidence), conditions: pj(r.conditions), outcome: pj(r.outcome), features: pj(r.features) };
}

/** Observations whose outcome window has elapsed but no outcome has been recorded. */
export function pendingOutcomes(olderThanMs: number, limit = 100) {
  return (getDb().query(`SELECT * FROM observations WHERE outcome IS NULL AND features IS NOT NULL AND ts < ? ORDER BY ts LIMIT ?`).all(now() - olderThanMs, limit) as any[]).map(hydrate);
}

export const FEATURE_NAMES = ['ret5m', 'ret1h', 'ret24h', 'rv1h', 'rv24h', 'volZ5m', 'rsi5m', 'rsi1h', 'adx1h', 'emaSlope1h'];

/**
 * Point-in-time similarity search: standardize features using statistics of the CANDIDATE POOL ONLY
 * (all strictly before the query time), Euclidean distance over available dims, deterministic tie-break by ts.
 * Only states whose outcome is already known (outcome window elapsed) are eligible.
 */
export function similarStates(asset: string | null, query: number[], beforeTs: number, k = 20) {
  const rows = (getDb().query(`SELECT id, ts, asset, features, outcome FROM observations WHERE features IS NOT NULL AND outcome IS NOT NULL AND ts < ? ${asset ? 'AND asset = ?' : ''} ORDER BY ts`)
    .all(...([beforeTs, ...(asset ? [asset] : [])] as any[])) as any[]).map(hydrate).filter((r) => Array.isArray(r.features) && r.outcome && r.outcome.availableAt <= beforeTs);
  if (rows.length < 5) return { n: rows.length, neighbors: [], stats: null, note: 'insufficient history (need >= 5 labelled states)' };
  const dims = query.length;
  const mu = new Array(dims).fill(0), sd = new Array(dims).fill(0), cnt = new Array(dims).fill(0);
  for (const r of rows) for (let d = 0; d < dims; d++) if (Number.isFinite(r.features[d])) { mu[d] += r.features[d]; cnt[d]++; }
  for (let d = 0; d < dims; d++) mu[d] = cnt[d] ? mu[d] / cnt[d] : 0;
  for (const r of rows) for (let d = 0; d < dims; d++) if (Number.isFinite(r.features[d])) sd[d] += (r.features[d] - mu[d]) ** 2;
  for (let d = 0; d < dims; d++) sd[d] = cnt[d] > 1 ? Math.sqrt(sd[d] / (cnt[d] - 1)) : 0;
  const z = (v: number[]) => v.map((x, d) => (sd[d] > 0 && Number.isFinite(x) ? (x - mu[d]) / sd[d] : NaN));
  const qz = z(query);
  const scored = rows.map((r) => {
    const rz = z(r.features);
    let s = 0, used = 0;
    const contrib: number[] = [];
    for (let d = 0; d < dims; d++) { if (Number.isFinite(qz[d]) && Number.isFinite(rz[d])) { const c = (qz[d] - rz[d]) ** 2; s += c; used++; contrib.push(c); } else contrib.push(NaN); }
    return { id: r.id, ts: r.ts, asset: r.asset, distance: used >= Math.ceil(dims / 2) ? Math.sqrt(s / used) : Infinity, contrib, outcome: r.outcome };
  }).filter((x) => Number.isFinite(x.distance)).sort((a, b) => a.distance - b.distance || a.ts - b.ts).slice(0, k);
  const fwd = scored.map((x) => x.outcome.ret1h).filter((x: number) => Number.isFinite(x)).sort((a: number, b: number) => a - b);
  const base = rows.map((r) => r.outcome.ret1h).filter((x: number) => Number.isFinite(x));
  const mean = (a: number[]) => a.reduce((s, x) => s + x, 0) / (a.length || 1);
  return {
    n: rows.length, neighbors: scored,
    stats: fwd.length ? {
      k: fwd.length, meanRet1h: mean(fwd), medianRet1h: fwd[Math.floor(fwd.length / 2)], pctPositive: fwd.filter((x: number) => x > 0).length / fwd.length,
      baselineMeanRet1h: mean(base), baselinePctPositive: base.filter((x: number) => x > 0).length / (base.length || 1),
    } : null,
    note: 'Neighbors may overlap in time (autocorrelated samples); this is descriptive history, not a calibrated probability.',
  };
}
