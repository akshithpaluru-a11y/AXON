// Agents, risk, paper trading, research and system API. All mutations are audited.
import { get, post, body, q, qn, need, ApiError, isDemo } from './http';
import { openManual } from '../trading/manual';
import { agents } from '../agents/runtime';
import { paper, PAPER_CONFIG } from '../trading/paper';
import { DEFAULT_POLICY } from '../trading/risk';
import { DEFAULT_BT, type BtConfig } from '../trading/backtest';
import { EXEC } from '../trading/exec-config';
import { listStrategies, setStrategyStage, listProposals, decideProposal, runResearch, saveBacktest, researchStats } from '../trading/research';
import { strategyById, STRATEGIES } from '../trading/strategies';
import { SCORING_RULES, SCORING_VERSION, SCORE_THRESHOLD } from '../agents/trading-agents';
import { historyForResearch } from '../market/candles';
import { primaryId, ASSET_IDS } from '../core/registry';
import { getDb, pj } from '../core/db';
import { now, recentLogs, httpStats } from '../core/util';
import { tradeStats, maxDrawdown } from '../../shared/stats';
import { llmStatus, llmUsage } from '../agents/llm';
import { krakenStats } from '../adapters/kraken';
import { barStats } from '../analytics/bars';
import { boot } from '../boot';
import { alpacaMirror, mirrorComparison, recentBrokerOrders } from '../broker/mirror';
import { equityTrend } from '../broker/equity-trend';
import { picksList } from '../trading/picks';
import { power, POWER_WARN } from '../core/power';
import { disk, DISK_WARN } from '../core/disk';

const ACTOR = 'operator';

get('/boot', () => boot.snapshot());
get('/system', () => ({
  asOf: now(), mode: paper.mode, uptimeMs: now() - boot.startedAt, demo: isDemo(),
  live: { available: false, reason: "Live trading is not implemented in this build. No code path places real orders. The only credentials accepted are optional Alpaca PAPER keys, used solely against Alpaca's paper endpoint." },
  alpaca: { state: alpacaMirror.state, reason: alpacaMirror.reason },
  power: (() => { const p = power(); return p ? { ...p, lowPct: POWER_WARN.lowPct } : null; })(),
  disk: (() => { const d = disk(); return d ? { ...d, lowGB: DISK_WARN.lowGB, critGB: DISK_WARN.critGB } : null; })(),
  llm: llmStatus(), llmUsage, http: httpStats, krakenBook: krakenStats, bars: barStats, research: researchStats,
  paper: { startingCash: PAPER_CONFIG.startingCash, takerFee: PAPER_CONFIG.takerFee, makerFee: PAPER_CONFIG.makerFee, venue: EXEC.venue, borrowFeePer4h: EXEC.borrowFeePer4h, funding: EXEC.funding, feeNote: `assumed ${EXEC.venue} fees (AXON_VENUE=futures|spot); override with AXON_TAKER_FEE / AXON_MAKER_FEE`, latencyMs: PAPER_CONFIG.latencyMs, orderStyle: PAPER_CONFIG.orderStyle,
    fillModel: PAPER_CONFIG.orderStyle === 'limit' ? 'post-only limit entries rest at the live best bid and fill only from real trades (queue model); stops and time stops walk the live L2 book' : 'market orders walk the live Coinbase L2 book after simulated latency' },
}));
get('/logs', (_r, _p, url) => ({ lines: recentLogs(qn(url, 'n', 300, 1, 2000)) }));
get('/audit', (_r, _p, url) => ({ items: (getDb().query('SELECT * FROM audit_log ORDER BY id DESC LIMIT ?').all(qn(url, 'limit', 200, 1, 1000)) as any[]).map((r) => ({ ...r, detail: pj(r.detail) })) }));

// ---------- agents ----------
get('/agents', () => ({ asOf: now(), agents: [...agents.values()].map((a) => a.snapshot()) }));
get('/agents/jobs', (_r, _p, url) => {
  const a = q(url, 'agent');
  const n = qn(url, 'limit', 100, 1, 1000);
  const rows = a ? getDb().query('SELECT * FROM agent_jobs WHERE agent=? ORDER BY started_at DESC LIMIT ?').all(a, n) : getDb().query('SELECT * FROM agent_jobs ORDER BY started_at DESC LIMIT ?').all(n);
  return { items: (rows as any[]).map((r) => ({ ...r, outputs: pj(r.outputs) })) };
});
const agent = (id: string) => { const a = agents.get(id); if (!a) throw new ApiError(404, 'unknown agent'); return a; };
post('/agents/:id/pause', (_r, p) => { agent(p.id).configure({ paused: true }, ACTOR); return agent(p.id).snapshot(); });
post('/agents/:id/resume', (_r, p) => { agent(p.id).configure({ paused: false }, ACTOR); return agent(p.id).snapshot(); });
post('/agents/:id/configure', async (req, p) => {
  const b = await body(req);
  const patch: any = {};
  if (b.intervalMs !== undefined) patch.intervalMs = b.intervalMs === null ? null : Number(b.intervalMs);
  if (b.assets !== undefined) { if (!Array.isArray(b.assets)) throw new ApiError(400, 'assets must be an array'); patch.assets = b.assets.map(String); }
  if (b.permittedStrategies !== undefined) {
    if (!Array.isArray(b.permittedStrategies) || !b.permittedStrategies.every((s: string) => strategyById.has(s))) throw new ApiError(400, 'unknown strategy');
    patch.permittedStrategies = b.permittedStrategies;
  }
  agent(p.id).configure(patch, ACTOR);
  return agent(p.id).snapshot();
});
post('/agents/:id/run', async (_r, p) => {
  const a = agent(p.id);
  if (!a.def.run) throw new ApiError(400, 'agent is event-driven');
  const res = await a.job('manual run (operator)', a.def.run);
  return { result: res, agent: a.snapshot() };
});

// ---------- risk ----------
get('/risk', () => {
  const e = paper.equity();
  const db = getDb();
  return {
    asOf: now(), killed: paper.killed, mode: paper.mode, policy: paper.policy, policyVersion: paper.policyVersion, defaults: DEFAULT_POLICY,
    account: { ...e, peak: paper.peakEquity, dayStartEquity: paper.dayStart.day >= 0 ? paper.dayStart.equity : e.equity, dailyLoss: paper.dayStart.day >= 0 ? Math.max(0, 1 - e.equity / paper.dayStart.equity) : 0, drawdown: paper.peakEquity ? 1 - e.equity / paper.peakEquity : 0, grossPct: e.equity ? e.exposure / e.equity : 0 },
    decisions: (db.query('SELECT * FROM risk_decisions ORDER BY ts DESC LIMIT 100').all() as any[]).map((r) => ({ ...r, checks: pj(r.checks) })),
    history: db.query('SELECT version, ts, changed_by, note FROM risk_policy ORDER BY version DESC LIMIT 20').all(),
    rejectionsByCheck: rejectionHistogram(),
  };
});
function rejectionHistogram() {
  const rows = getDb().query('SELECT checks FROM risk_decisions WHERE approved=0 AND ts>?').all(now() - 86_400_000) as any[];
  const h: Record<string, number> = {};
  for (const r of rows) for (const c of pj<any[]>(r.checks, [])) if (!c.pass) h[c.name] = (h[c.name] ?? 0) + 1;
  return h;
}
post('/risk/policy', async (req) => { const b = await body(req); return paper.updatePolicy(b.patch ?? {}, ACTOR, String(b.note ?? '').slice(0, 200)); });
post('/risk/kill', async (req) => { const b = await body(req); paper.setKill(!!b.on, ACTOR); return { killed: paper.killed }; });
post('/risk/flatten', async () => paper.flattenAll(ACTOR));

// ---------- Alpaca paper mirror (keys never leave the server; none of these fields contain them) ----------
const mirrorOn = () => alpacaMirror.state !== 'off' && alpacaMirror.state !== 'no_keys';
get('/broker/alpaca', (_r, _p, url) => ({ asOf: now(), ...alpacaMirror.status(),
  comparison: mirrorOn() ? mirrorComparison(qn(url, 'limit', 30, 1, 200)) : [],
  orders: mirrorOn() ? recentBrokerOrders(50) : [], trend: equityTrend.status() }));
// the 200-day trend rule on SPY, QQQ and the biggest US stocks (broker/equity-trend.ts), paper only
get('/broker/trend', () => ({ asOf: now(), ...equityTrend.status() }));
// every stock and coin the bot is in, with entries, exit lines, stops, targets and waiting orders (COPY, scripts/picks.ts)
get('/bot/picks', () => picksList({ now: now(), trend: equityTrend.status(), chart: (s) => equityTrend.chart(s, 6),
  positions: [...paper.positions.values()], working: [...paper.working.values()], price: (id, side) => paper.markPrice(id, side) }));
// daily closes and the 200-day average for the STOCKS page, from the runner's own cache (no extra fetches)
get('/broker/trend/sparks', (_r, _p, url) => {
  const n = qn(url, 'n', 130, 10, 520);
  const series: Record<string, { close: number[]; avg: (number | null)[] }> = {};
  for (const s of equityTrend.symbols()) {
    const pts = equityTrend.chart(s, n);
    if (pts) series[s] = { close: pts.map((p) => p.close), avg: pts.map((p) => p.avg) };
  }
  return { asOf: now(), n, series };
});
get('/broker/trend/chart', (_r, _p, url) => {
  const symbol = need(q(url, 'symbol'), 'symbol').toUpperCase();
  if (!equityTrend.symbols().includes(symbol)) throw new ApiError(404, `${symbol} is not one of the trend rule's symbols`);
  return { asOf: now(), symbol, points: equityTrend.chart(symbol) ?? [] };
});
// results of scripts/options-test.ts (the day-trade rules as same-day SPY options), for the OPTIONS page. Read-only:
// nothing on this path can place an option order.
get('/research/options-test', async () => {
  const f = Bun.file(process.env.AXON_OPTIONS_TEST ?? 'data/options-test.json');
  if (!(await f.exists())) return { asOf: now(), missing: true, how: 'bun scripts/options-test.ts' };
  return { asOf: now(), missing: false, ...(await f.json()) };
});

// ---------- paper ----------
get('/paper/account', () => ({ asOf: now(), ...paper.equity(), peak: paper.peakEquity, startingCash: PAPER_CONFIG.startingCash,
  orderStyle: PAPER_CONFIG.orderStyle, makerFee: PAPER_CONFIG.makerFee, takerFee: PAPER_CONFIG.takerFee,
  working: [...paper.working.values()].map(({ req: _r, ...w }) => w), positions: [...paper.positions.values()].map((p) => ({ ...p, mark: paper.markPrice(p.instrument, p.side) })) }));
get('/paper/orders', (_r, _p, url) => ({ items: (getDb().query('SELECT * FROM orders ORDER BY ts DESC LIMIT ?').all(qn(url, 'limit', 200, 1, 2000)) as any[]).map((r) => ({ ...r, evidence: pj(r.evidence) })) }));
get('/paper/orders/:id', (_r, p) => {
  const db = getDb();
  const o = db.query('SELECT * FROM orders WHERE id=?').get(p.id) as any;
  if (!o) throw new ApiError(404, 'unknown order');
  const rd = db.query('SELECT * FROM risk_decisions WHERE client_order_id=? ORDER BY ts DESC LIMIT 1').get(o.client_order_id) as any;
  return { order: { ...o, evidence: pj(o.evidence) }, events: db.query('SELECT * FROM order_events WHERE order_id=? ORDER BY id').all(p.id), fills: db.query('SELECT * FROM fills WHERE order_id=?').all(p.id), risk: rd ? { ...rd, checks: pj(rd.checks) } : null };
});
get('/paper/fills', (_r, _p, url) => ({ items: getDb().query('SELECT f.*, o.instrument, o.side, o.intent FROM fills f JOIN orders o ON o.id=f.order_id ORDER BY f.ts DESC LIMIT ?').all(qn(url, 'limit', 200, 1, 2000)) }));
get('/paper/positions', (_r, _p, url) => ({ open: [...paper.positions.values()].map((p) => ({ ...p, mark: paper.markPrice(p.instrument, p.side) })), closed: (getDb().query(`SELECT * FROM positions WHERE status='closed' ORDER BY closed_at DESC LIMIT ?`).all(qn(url, 'limit', 200, 1, 2000)) as any[]).map((r) => ({ ...r, meta: pj(r.meta) })) }));
get('/paper/equity', (_r, _p, url) => ({ items: getDb().query('SELECT * FROM equity_snapshots WHERE mode=? AND ts>? ORDER BY ts').all('paper', now() - qn(url, 'hours', 48, 1, 24 * 90) * 3600_000) }));
get('/paper/performance', () => {
  const db = getDb();
  const closed = db.query(`SELECT * FROM positions WHERE status='closed' AND mode='paper' ORDER BY closed_at`).all() as any[];
  const st = tradeStats(closed.map((p) => p.realized_pnl));
  const eq = (db.query(`SELECT equity FROM equity_snapshots WHERE mode='paper' ORDER BY ts`).all() as any[]).map((r) => r.equity);
  const byStrategy: Record<string, number[]> = {};
  for (const p of closed) (byStrategy[p.strategy] ??= []).push(p.realized_pnl);
  const entries = db.query(`SELECT ts FROM orders WHERE intent='entry' AND status IN ('filled','partially_filled') AND ts>?`).all(now() - 24 * 3600_000) as any[];
  const firstEver = (db.query(`SELECT MIN(ts) t FROM orders WHERE intent='entry'`).get() as any)?.t;
  return {
    asOf: now(), ...st, maxDrawdown: eq.length ? maxDrawdown(eq).mdd : 0, fees: closed.reduce((a, p) => a + (p.fees ?? 0), 0),
    avgHoldMin: closed.length ? closed.reduce((a, p) => a + (p.closed_at - p.opened_at), 0) / closed.length / 60_000 : null,
    byStrategy: Object.fromEntries(Object.entries(byStrategy).map(([k, v]) => [k, tradeStats(v)])),
    exitReasons: closed.reduce((m: Record<string, number>, p) => ((m[p.exit_reason] = (m[p.exit_reason] ?? 0) + 1), m), {}),
    trades24h: entries.length, tradesPerHour24h: entries.length / 24, firstEntryAt: firstEver ?? null,
    target: '1–5 trades/hour is an observed-frequency target only; the system never forces trades.',
  };
});
post('/paper/close/:id', async (_r, p) => ({ ok: await paper.exit(p.id, 'operator_close') }));
// the operator's own paper trade (e.g. "long BTC for a week"): same risk gate and engine as the bot, strategy manual@1
post('/paper/manual', async (req) => {
  const b = await body(req);
  try { return await openManual({ asset: b.asset, side: b.side, days: b.days, stopPct: b.stopPct, stopAtr: b.stopAtr, targetR: b.targetR, note: b.note, size: b.size === 'max' ? 'max' : undefined, riskPct: b.riskPct }); }
  catch (e) { throw new ApiError(400, (e as Error).message); }
});
post('/paper/reset', () => { paper.resetAccount(ACTOR); return { ok: true }; });

// ---------- orchestration ----------
get('/candidates', (_r, _p, url) => ({ scoring: { version: SCORING_VERSION, threshold: SCORE_THRESHOLD, rules: SCORING_RULES }, items: (getDb().query('SELECT * FROM candidates ORDER BY ts DESC LIMIT ?').all(qn(url, 'limit', 200, 1, 2000)) as any[]).map((r) => ({ ...r, reasons: pj(r.reasons), evidence: pj(r.evidence) })) }));
get('/signals', (_r, _p, url) => ({ items: (getDb().query('SELECT * FROM signals ORDER BY ts DESC LIMIT ?').all(qn(url, 'limit', 200, 1, 2000)) as any[]).map((r) => ({ ...r, evidence: pj(r.evidence) })) }));

// ---------- research ----------
get('/strategies', () => ({ items: listStrategies().map((s) => ({ ...s, grid: strategyById.get(s.id)?.grid, defaults: strategyById.get(s.id)?.defaults, minBars: strategyById.get(s.id)?.minBars })) }));
post('/strategies/:id/stage', async (req, p) => { const b = await body(req); if (!['paper', 'research', 'retired'].includes(b.stage)) throw new ApiError(400, 'stage must be paper|research|retired'); setStrategyStage(p.id, b.stage, ACTOR); return { ok: true }; });
get('/research/backtests', (_r, _p, url) => ({ items: (getDb().query('SELECT id, ts, strategy_id, params, instrument, tf, from_ts, to_ts, kind, config_hash FROM backtests ORDER BY ts DESC LIMIT ?').all(qn(url, 'limit', 50, 1, 500)) as any[]).map((r) => ({ ...r, params: pj(r.params) })) }));
get('/research/backtests/:id', (_r, p) => { const r = getDb().query('SELECT * FROM backtests WHERE id=?').get(p.id) as any; if (!r) throw new ApiError(404, 'unknown backtest'); return { ...r, params: pj(r.params), result: pj(r.result) }; });

async function researchInputs(b: any) {
  const s = strategyById.get(String(b.strategyId));
  if (!s) throw new ApiError(400, 'unknown strategy');
  const asset = String(b.asset ?? 'BTC');
  if (!ASSET_IDS.includes(asset)) throw new ApiError(400, 'unknown asset');
  const days = Math.max(2, Math.min(30, Number(b.days ?? 14)));
  const inst = primaryId(asset);
  const bars = await historyForResearch(inst, s.tf, days);
  if (bars.length < s.minBars + 50) throw new ApiError(409, `insufficient history: ${bars.length} bars`);
  // Only the entry style is caller-selectable; every other cost assumption stays the server's.
  if (b.orderStyle !== undefined && b.orderStyle !== 'market' && b.orderStyle !== 'limit') throw new ApiError(400, 'orderStyle must be market or limit');
  const cfg: BtConfig = { ...DEFAULT_BT, ...(b.orderStyle ? { orderStyle: b.orderStyle } : {}) };
  return { s, inst, bars, days, cfg };
}
post('/research/backtest', async (req) => {
  const b = await body(req);
  const { s, inst, bars, cfg } = await researchInputs(b);
  const params = { ...s.defaults, ...(b.params ?? {}) };
  for (const [k, v] of Object.entries(params)) if (typeof v !== 'number' || !Number.isFinite(v)) throw new ApiError(400, `bad param ${k}`);
  const result = await runResearch({ kind: 'backtest', bars, strategyId: s.id, params, cfg });
  const id = saveBacktest(s.id, params, inst, s.tf, bars, 'backtest', result, cfg);
  return { id, instrument: inst, tf: s.tf, bars: bars.length, result, disclaimer: `Historical simulation with fees, slippage and ${cfg.orderStyle === 'limit' ? 'trade-through limit fills' : 'next-bar fills'}. Not a guarantee of future performance.` };
});
post('/research/walkforward', async (req) => {
  const b = await body(req);
  const { s, inst, bars, cfg } = await researchInputs(b);
  const result = await runResearch({ kind: 'walkforward', bars, strategyId: s.id, folds: Math.max(2, Math.min(8, Number(b.folds ?? 4))), cfg });
  const id = saveBacktest(s.id, 'walk-forward grid', inst, s.tf, bars, 'walkforward', result, cfg);
  return { id, instrument: inst, tf: s.tf, bars: bars.length, result };
});
get('/research/proposals', () => ({ items: listProposals() }));
post('/research/proposals/:id/approve', async (req, p) => { const b = await body(req); decideProposal(p.id, true, ACTOR, String(b.note ?? '')); return { ok: true }; });
post('/research/proposals/:id/reject', async (req, p) => { const b = await body(req); decideProposal(p.id, false, ACTOR, String(b.note ?? '')); return { ok: true }; });

void need; void STRATEGIES;
