// Bot performance + per-trade review API (BOT page). Read-only over the paper ledger, plus the review controls.
import { get, post, body, ApiError } from './http';
import { getDb, pj } from '../core/db';
import { now } from '../core/util';
import { tradeStats, maxDrawdown } from '../../shared/stats';
import { paper, PAPER_CONFIG } from '../trading/paper';
import { listStrategies, listProposals, setStrategyStage } from '../trading/research';
import { reviews, autoApply, setAutoApply, scoreRecord, REVIEW_RULES, REVIEW_VERSION } from '../trading/review';

const ACTOR = 'operator';

get('/bot/summary', () => {
  const db = getDb();
  const closed = db.query(`SELECT p.*, o.avg_price AS entry_avg, o.filled_qty AS entry_qty, o.type AS entry_type, x.type AS exit_type
    FROM positions p LEFT JOIN orders o ON o.id=p.entry_order_id LEFT JOIN orders x ON x.id=p.exit_order_id
    WHERE p.status='closed' AND p.mode='paper' ORDER BY p.closed_at DESC LIMIT 500`).all() as any[];
  const rv = new Map(reviews(1000).map((r) => [r.positionId, r]));
  const trades = closed.map((p) => {
    const notional = (p.entry_avg ?? p.entry_price) * (p.entry_qty ?? p.qty);
    return { id: p.id, asset: p.asset, instrument: p.instrument, strategy: p.strategy, opened: p.opened_at, closed: p.closed_at, holdMs: p.closed_at - p.opened_at,
      qty: p.entry_qty ?? p.qty, entry: p.entry_price, exit: p.exit_price, entryType: p.entry_type, exitType: p.exit_type, reason: p.exit_reason,
      pnl: p.realized_pnl, fees: p.fees, notional, ret: notional > 0 ? p.realized_pnl / notional : null, mfe: p.mfe, mae: p.mae, review: rv.get(p.id) ?? null };
  });
  const open = [...paper.positions.values()].map((p: any) => {
    const mark = paper.markPrice(p.instrument);
    const upnl = mark != null ? (mark - p.entry_price) * p.qty : null;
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
      versionRecord: sc.stats, atRisk: sc.reasons, lastReview: last ?? null, pendingProposals: props.filter((p) => p.strategy_id === s.id && p.status === 'pending') };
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
    review: { version: REVIEW_VERSION, rules: REVIEW_RULES, autoApply: autoApply() },
  };
});

post('/bot/auto-apply', async (req) => { const b = await body(req); setAutoApply(!!b.on, ACTOR); return { autoApply: autoApply() }; });
post('/bot/strategy/:id/:action', (_r, p) => {
  if (p.action !== 'retire' && p.action !== 'reactivate') throw new ApiError(400, 'action must be retire or reactivate');
  setStrategyStage(p.id, p.action === 'retire' ? 'retired' : 'paper', ACTOR);
  return { ok: true };
});
void pj;
