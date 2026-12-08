// Bot performance + per-trade review API (BOT page). Read-only over the paper ledger, plus the review controls.
import { get, post, body, qn, ApiError } from './http';
import { getDb, pj } from '../core/db';
import { now } from '../core/util';
import { tradeStats, maxDrawdown } from '../../shared/stats';
import { paper, PAPER_CONFIG } from '../trading/paper';
import { listStrategies, listProposals, setStrategyStage } from '../trading/research';
import { reviews, autoApply, setAutoApply, scoreRecord, lossCapPct, REVIEW_RULES, REVIEW_VERSION } from '../trading/review';
import { sizeMultiplier, ADAPTIVE_RULES, ADAPTIVE_VERSION } from '../trading/adaptive';
import { STRATEGIES } from '../trading/strategies';
import { SCORE_THRESHOLD, evalStats } from '../agents/trading-agents';
import { ASSETS } from '../core/registry';

const ACTOR = 'operator';

get('/bot/summary', () => {
  const db = getDb();
  const closed = db.query(`SELECT p.*, o.avg_price AS entry_avg, o.filled_qty AS entry_qty, o.type AS entry_type, x.type AS exit_type
    FROM positions p LEFT JOIN orders o ON o.id=p.entry_order_id LEFT JOIN orders x ON x.id=p.exit_order_id
    WHERE p.status='closed' AND p.mode='paper' ORDER BY p.closed_at DESC LIMIT 500`).all() as any[];
  const rv = new Map(reviews(1000).map((r) => [r.positionId, r]));
  const trades = closed.map((p) => {
    const notional = (p.entry_avg ?? p.entry_price) * (p.entry_qty ?? p.qty);
    return { id: p.id, asset: p.asset, instrument: p.instrument, strategy: p.strategy, side: p.side ?? 'long', opened: p.opened_at, closed: p.closed_at, holdMs: p.closed_at - p.opened_at,
      qty: p.entry_qty ?? p.qty, entry: p.entry_price, exit: p.exit_price, entryType: p.entry_type, exitType: p.exit_type, reason: p.exit_reason,
      pnl: p.realized_pnl, fees: p.fees, notional, ret: notional > 0 ? p.realized_pnl / notional : null, mfe: p.mfe, mae: p.mae, review: rv.get(p.id) ?? null };
  });
  const open = [...paper.positions.values()].map((p: any) => {
    const mark = paper.markPrice(p.instrument, p.side);
    const upnl = mark != null ? (p.side === 'short' ? p.entry_price - mark : mark - p.entry_price) * p.qty - paper.accruedBorrow(p) : null;
    return { ...p, mark, upnl, uret: upnl != null ? upnl / (p.entry_price * p.qty) : null };
  });
  const eqRows = db.query(`SELECT ts, equity FROM equity_snapshots WHERE mode='paper' ORDER BY ts`).all() as { ts: number; equity: number }[];
  const e = paper.equity();
  const st = tradeStats(closed.map((p) => p.realized_pnl));
  const rets = trades.map((t) => t.ret).filter((x): x is number => x != null);
  const byStrat = new Map<string, any[]>();
  for (const t of trades) (byStrat.get(t.strategy.split('@')[0]) ?? byStrat.set(t.strategy.split('@')[0], []).get(t.strategy.split('@')[0])!).push(t);
  const props = listProposals(100);
  const strategies = listStrategies().map((s) => {
    const ts = byStrat.get(s.id) ?? [];
    const sst = tradeStats(ts.map((t) => t.pnl));
    const sc = scoreRecord(s.id, s.version);
    const last = ts.map((t) => t.review).find((r) => r);
    return { id: s.id, version: s.version, stage: s.stage, params: s.params, trades: sst.trades, winRate: sst.winRate, pnl: ts.reduce((a, t) => a + t.pnl, 0),
      expectancy: sst.expectancy, profitFactor: sst.profitFactor, avgRet: ts.length ? ts.reduce((a, t) => a + (t.ret ?? 0), 0) / ts.length : null,
      versionRecord: sc.stats, atRisk: sc.reasons, lastReview: last ?? null, size: sizeMultiplier(s.id), pendingProposals: props.filter((p) => p.strategy_id === s.id && p.status === 'pending') };
  });
  const fills = db.query(`SELECT f.ts, f.price, f.qty, f.fee, f.liquidity, o.instrument, o.side, o.intent, o.type, o.strategy, o.position_id
    FROM fills f JOIN orders o ON o.id=f.order_id ORDER BY f.ts DESC LIMIT 200`).all();
  return {
    asOf: now(), startingCash: PAPER_CONFIG.startingCash, equity: e.equity, cash: e.cash, realized: e.realized, unrealized: e.unrealized,
    ret: e.equity / PAPER_CONFIG.startingCash - 1, fees: closed.reduce((a, p) => a + (p.fees ?? 0), 0),
    maxDrawdown: eqRows.length ? maxDrawdown(eqRows.map((r) => r.equity)).mdd : null,
    stats: { ...st, avgRet: rets.length ? rets.reduce((a, b) => a + b, 0) / rets.length : null, best: rets.length ? Math.max(...rets) : null, worst: rets.length ? Math.min(...rets) : null },
    equityCurve: eqRows.filter((_, i) => i % Math.max(1, Math.floor(eqRows.length / 600)) === 0),
    trades, open, fills, strategies,
    review: { version: REVIEW_VERSION, rules: REVIEW_RULES, autoApply: autoApply(), lossCapPct: lossCapPct() },
    policy: { version: paper.policyVersion, riskPerTradePct: paper.policy.riskPerTradePct, maxPositionPct: paper.policy.maxPositionPct, maxGrossExposurePct: paper.policy.maxGrossExposurePct, maxDrawdownPct: paper.policy.maxDrawdownPct, maxDailyLossPct: paper.policy.maxDailyLossPct, maxOpenPositions: paper.policy.maxOpenPositions },
    adaptive: { version: ADAPTIVE_VERSION, rules: ADAPTIVE_RULES },
  };
});

post('/bot/auto-apply', async (req) => { const b = await body(req); setAutoApply(!!b.on, ACTOR); return { autoApply: autoApply() }; });
post('/bot/strategy/:id/:action', (_r, p) => {
  if (p.action !== 'retire' && p.action !== 'reactivate') throw new ApiError(400, 'action must be retire or reactivate');
  setStrategyStage(p.id, p.action === 'retire' ? 'retired' : 'paper', ACTOR);
  return { ok: true };
});

// Activity feed for the BOTS page and the desk character: every line is a real recorded event (a scored signal, a
// risk decision, a fill, a review). Nothing is generated or embellished; the wording is a fixed template.
const NAME = new Map(STRATEGIES.map((x) => [x.id, x.name.toLowerCase()]));
const sname = (s: string) => NAME.get(String(s).split('@')[0]) ?? String(s).split('@')[0];
const asset = (inst: string) => String(inst).split(':')[1]?.replace('-USD', '') ?? inst;
const humanReject = (r: string) => {
  const m = /^regime_mismatch: (\S+) not in \[(.*)\]$/.exec(r);
  if (m) return `wants ${m[2].split(', ').map((x) => x.replace(/_/g, ' ')).join(' or ')}, market is ${m[1].replace(/_/g, ' ')}`;
  return r.replace(/_/g, ' ');
};
export interface ActivityEvent { ts: number; kind: 'scan' | 'risk' | 'order' | 'buy' | 'sell' | 'short' | 'cover' | 'review'; tone: 'dim' | 'warn' | 'info' | 'up' | 'dn'; asset: string | null; text: string }
get('/bot/activity', (_r, _p, url) => {
  const db = getDb();
  const n = qn(url, 'limit', 60, 1, 300);
  const ev: ActivityEvent[] = [];
  const cands = db.query(`SELECT c.ts, c.instrument, c.strategy, c.direction, c.score, c.status, c.reasons, o.reject_reason FROM candidates c LEFT JOIN orders o ON o.id=c.order_id ORDER BY c.ts DESC LIMIT ?`).all(n) as any[];
  for (const c of cands) {
    const a = asset(c.instrument), st = sname(c.strategy), r = pj<any>(c.reasons, {});
    if (c.status === 'rejected') ev.push({ ts: c.ts, kind: 'scan', tone: 'dim', asset: a, text: `${a} ${st}: pass, ${r?.reject ? humanReject(r.reject) : `score ${c.score} < ${SCORE_THRESHOLD}`}` });
    else if (c.status === 'risk_rejected') ev.push({ ts: c.ts, kind: 'risk', tone: 'warn', asset: a, text: `${a} ${st} scored ${c.score}, risk gate said no: ${String(c.reject_reason ?? 'see RISK').split(';')[0].replace(/_/g, ' ')}` });
    else if (c.status === 'ordered') ev.push({ ts: c.ts, kind: 'order', tone: 'info', asset: a, text: `${a} ${st} scored ${c.score}, passed every risk check: placing a ${c.direction === 'short' ? 'short (sell first, buy back later)' : 'buy'}` });
    else if (c.status === 'expired') ev.push({ ts: c.ts, kind: 'scan', tone: 'dim', asset: a, text: `${a} ${st}: signal expired before it could be placed` });
  }
  const fills = db.query(`SELECT f.ts, f.price, f.qty, o.instrument, o.side, o.intent, o.position_id, p.realized_pnl, p.entry_price, p.status AS pstatus, p.exit_reason
    FROM fills f JOIN orders o ON o.id=f.order_id LEFT JOIN positions p ON p.id=o.position_id ORDER BY f.ts DESC LIMIT ?`).all(n) as any[];
  for (const f of fills) {
    const a = asset(f.instrument);
    // entry buy = BUY, entry sell = SHORT, exit sell = SELL (closes a long), exit buy = COVER (closes a short)
    if (f.intent === 'entry') ev.push({ ts: f.ts, kind: f.side === 'sell' ? 'short' : 'buy', tone: f.side === 'sell' ? 'dn' : 'up', asset: a, text: `${f.side === 'sell' ? 'SHORT' : 'BUY'} ${+Number(f.qty).toPrecision(5)} ${a} @ ${+Number(f.price).toPrecision(6)}` });
    else {
      const cover = f.side === 'buy';
      const r = f.entry_price ? (cover ? (f.entry_price - f.price) / f.entry_price : f.price / f.entry_price - 1) : null;
      ev.push({ ts: f.ts, kind: cover ? 'cover' : 'sell', tone: (f.realized_pnl ?? r ?? 0) >= 0 ? 'up' : 'dn', asset: a,
        text: `${cover ? 'COVER' : 'SELL'} ${a} @ ${+Number(f.price).toPrecision(6)}${r != null ? ` (${r >= 0 ? '+' : ''}${(r * 100).toFixed(2)}% before fees)` : ''}${f.exit_reason ? `, ${String(f.exit_reason).replace(/_/g, ' ')}` : ''}` });
    }
  }
  for (const r of reviews(n)) {
    const tone = r.verdict === 'retire' ? 'dn' : r.verdict === 'improve' ? 'info' : 'dim';
    ev.push({ ts: r.ts, kind: 'review', tone, asset: r.asset, text: `Review ${sname(r.strategy)}: ${r.verdict.toUpperCase()}. ${r.reasons.filter((x) => !x.startsWith('reviewed after the fact')).join('; ')}` });
  }
  ev.sort((x, y) => y.ts - x.ts);
  const lastScan = cands[0]?.ts ?? null;
  const live = listStrategies().filter((s) => s.stage === 'paper').map((s) => s.id);
  return { asOf: now(), watching: ASSETS.length, strategiesLive: live, lastScan, lastEval: evalStats.lastAt || null, barsEvaluated: evalStats.bars, lastEvalAsset: evalStats.lastAsset || null, events: ev.slice(0, n) };
});

// One trade, explained: why it bought (signal facts, score breakdown, risk checks), how it went, why it sold, and what
// the review did afterwards. All of it is read back from what was recorded at the time.
get('/bot/trade/:id', (_r, p) => {
  const db = getDb();
  const pos = db.query('SELECT * FROM positions WHERE id=?').get(p.id) as any;
  if (!pos) throw new ApiError(404, 'unknown position');
  const entry = pos.entry_order_id ? db.query('SELECT * FROM orders WHERE id=?').get(pos.entry_order_id) as any : null;
  const exit = pos.exit_order_id ? db.query('SELECT * FROM orders WHERE id=?').get(pos.exit_order_id) as any : null;
  const cand = entry ? db.query('SELECT ts, score, status, regime, reasons FROM candidates WHERE order_id=?').get(entry.id) as any : null;
  const risk = entry ? db.query('SELECT ts, approved, checks, policy_version FROM risk_decisions WHERE client_order_id=? ORDER BY ts LIMIT 1').get(entry.client_order_id) as any : null;
  const ev = pj<any>(entry?.evidence, {});
  const checks = pj<any[]>(risk?.checks, []);
  const notional = (entry?.avg_price ?? pos.entry_price) * (entry?.filled_qty ?? pos.qty);
  return {
    id: pos.id, asset: pos.asset, instrument: pos.instrument, strategy: pos.strategy, strategyName: sname(pos.strategy), status: pos.status, side: pos.side ?? 'long',
    borrowFee: pj<any>(pos.meta, {})?.borrowFee ?? null,
    opened: pos.opened_at, closed: pos.closed_at, qty: pos.qty, entry: pos.entry_price, exit: pos.exit_price, stop: pos.stop, target: pos.take_profit, timeStopAt: pos.time_stop_at,
    pnl: pos.realized_pnl, fees: pos.fees, ret: pos.status === 'closed' && notional > 0 ? pos.realized_pnl / notional : null, mfe: pos.mfe, mae: pos.mae, exitReason: pos.exit_reason,
    why: {
      rationale: entry?.rationale ?? pj<any>(pos.meta, {})?.rationale ?? null,
      invalidation: entry?.invalidation ?? null,
      facts: Array.isArray(ev.signal) ? ev.signal : [],
      score: cand?.score ?? null, threshold: SCORE_THRESHOLD, parts: Array.isArray(ev.parts) ? ev.parts : pj<any>(cand?.reasons, {})?.parts ?? [], regime: cand?.regime ?? null,
      risk: risk ? { approved: !!risk.approved, policyVersion: risk.policy_version, passed: checks.filter((c) => c.pass).length, total: checks.length,
        notable: checks.filter((c) => ['short_allowed', 'spread', 'slippage', 'cost_vs_target', 'adaptive_size', 'gross_exposure', 'book_participation'].includes(c.name)).map((c) => ({ name: c.name, detail: c.detail })) } : null,
      orderType: entry?.type ?? null, limitPrice: entry?.limit_price ?? null, refPrice: entry?.ref_price ?? null, slippageBps: entry?.slippage_bps ?? null,
    },
    exitOrder: exit ? { type: exit.type, avg: exit.avg_price, slippageBps: exit.slippage_bps } : null,
    review: reviews(2000).find((r) => r.positionId === pos.id) ?? null,
  };
});
void pj;
