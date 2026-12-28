// Per-trade strategy review (review-v1). After every closed paper trade, the strategy that took it is re-scored on
// its paper record, and one of three things happens:
//   RETIRE   the strategy stops trading (stage 'retired'). The operator can switch it back on from the BOT page.
//   IMPROVE  a walk-forward search ran on the traded asset and found parameters that clear the evidence bar. They
//            become a proposal, which waits for the operator on the BOT page: it comes from one coin and would apply to
//            every coin, so auto-apply leaves it alone while the strategy trades (research.ts selfTunes).
//   KEEP     the record is too short to judge, or research found nothing better. It keeps trading as is.
// One trade is noise, so the retire rules need either a real sample or a hard loss cap, and "improve" is decided
// by out-of-sample research, never by the last trade alone. Every review is written to the audit log.
import { getDb, audit, getSetting, setSetting, pj } from '../core/db';
import { log, now } from '../core/util';
import { tradeStats } from '../../shared/stats';
import { hub } from '../market/hub';
import { historyForResearch } from '../market/candles';
import { paper, paperBus, PAPER_CONFIG } from './paper';
import { strategyById } from './strategies';
import { listStrategies, setStrategyStage, runResearch, saveBacktest, createProposal, autoDecide } from './research';
import { adaptAfterTrade, seedSizesFromHistory } from './adaptive';
import { deepResult } from './deep-evidence';

export const REVIEW_VERSION = 'review-v1';
export const REVIEW_RULES = {
  minTrades: 5,          // with at least this many trades on the current version...
  maxProfitFactor: 0.8,  // ...retire if profit factor is below this AND expectancy is negative
  maxConsecLosses: 5,    // retire after this many losses in a row
  maxLossPct: 0.02,      // retire if the strategy's all-time paper loss exceeds this share of starting cash
  // evidence bar for an improvement (same as A08's proposal bar)
  oosMinTrades: 20, oosMinPf: 1.1, oosMinP05: -0.05,
  // A strategy whose year-long test is robust (deep-evidence.ts) on its current parameters gets a sample that can tell
  // it apart from bad luck. breakout_week's two-year record wins 37% of trades at +0.15R: its 5-trade sample fails the
  // rule above about half the time and it has 5 losses in a row within 50 trades 90% of the time, so those rules
  // retired it on Dec 20 for normal variance. Here only a 30-trade sample that clearly loses retires it, plus the
  // all-time loss cap (unchanged), which stops a strategy that truly broke within about 25 straight losses.
  robust: { minTrades: 30, maxProfitFactor: 0.5 },
};

export type Verdict = 'retire' | 'improve' | 'keep';
export interface Review {
  positionId: string; strategy: string; version: string; asset: string; ts: number; verdict: Verdict; reasons: string[];
  stats: { trades: number; winRate: number; expectancy: number; profitFactor: number; consecLosses: number; allTimePnl: number };
  research?: { backtestId?: string; oosTrades?: number; oosExpectancy?: number; oosPf?: number; proposal?: string | null; applied?: boolean; error?: string };
  size?: { before: number; after: number };
  backfill?: boolean;
}

/** The loss cap scales with position risk, so a bigger risk setting doesn't retire a strategy on its first stop-out. */
export const lossCapPct = () => Math.max(REVIEW_RULES.maxLossPct, 4 * (paper.policy?.riskPerTradePct ?? 0));

const money = (x: number) => `${x < 0 ? '-' : ''}$${Math.abs(x).toFixed(2)}`;

export const autoApply =() => getSetting<boolean>('review_auto_apply', false);
export function setAutoApply(on: boolean, actor: string) { setSetting('review_auto_apply', on); audit(actor, 'review_auto_apply', { on }); }

/** Closed paper trades for a strategy id, oldest first, with the version that took them. */
function closedFor(strategyId: string) {
  return (getDb().query(`SELECT id, strategy, realized_pnl, closed_at FROM positions WHERE status='closed' AND mode='paper' AND strategy LIKE ? ORDER BY closed_at`)
    .all(`${strategyId}@%`) as { id: string; strategy: string; realized_pnl: number; closed_at: number }[]);
}

/** When the operator last set a strategy back to paper trading (0 if never). */
function reactivatedAt(strategyId: string) {
  const rows = getDb().query(`SELECT ts, detail FROM audit_log WHERE action='strategy_stage' AND detail LIKE ? ORDER BY id DESC LIMIT 50`)
    .all(`%"id":"${strategyId}"%`) as { ts: number; detail: string }[];
  return rows.find((r) => pj<{ stage?: string }>(r.detail, {}).stage === 'paper')?.ts ?? 0;
}

/** Score a strategy's record up to and including one position. Pure apart from the read. Pass the live params to use
 *  the long-history rules when its year-long test is robust; without them (or for a result on other params) the
 *  short-sample rules apply. */
export function scoreRecord(strategyId: string, version: string, upTo = Infinity, params?: Record<string, number> | null) {
  const all = closedFor(strategyId).filter((p) => p.closed_at <= upTo);
  // trades before the operator last switched it back on don't count toward the sample rules (the loss cap still does)
  const since = reactivatedAt(strategyId);
  const cur = all.filter((p) => p.strategy === `${strategyId}@${version}` && p.closed_at > since);
  const st = tradeStats(cur.map((p) => p.realized_pnl));
  let consec = 0;
  for (let i = cur.length - 1; i >= 0 && cur[i].realized_pnl < 0; i--) consec++;
  const allTimePnl = all.reduce((a, p) => a + p.realized_pnl, 0);
  // Judged on the trades the market pause lets through, which are the ones it takes. The whole record says "mixed" for
  // failed_breakout_1h because it includes healthy markets, where the pause keeps it out; on the weak ones it is robust,
  // yet the 5-trade rule fails on 42% of its 5-trade stretches there, and it retired the strategy on Dec 27 2026.
  const deep = params ? deepResult(strategyId, params) : null;
  const robust = (deep?.gated ?? deep)?.verdict === 'robust';
  const minTrades = robust ? REVIEW_RULES.robust.minTrades : REVIEW_RULES.minTrades;
  const maxPf = robust ? REVIEW_RULES.robust.maxProfitFactor : REVIEW_RULES.maxProfitFactor;
  const reasons: string[] = [];
  const cap = lossCapPct(), capUsd = cap * PAPER_CONFIG.startingCash;
  if (allTimePnl < -capUsd) reasons.push(`all-time paper loss $${(-allTimePnl).toFixed(2)} exceeds the ${+(cap * 100).toFixed(1)}% cap ($${capUsd.toFixed(0)})`);
  if (!robust && consec >= REVIEW_RULES.maxConsecLosses) reasons.push(`${consec} losses in a row`);
  if (st.trades >= minTrades && st.expectancy < 0 && !(st.profitFactor >= maxPf))
    reasons.push(`${st.trades} trades on v${version}: expectancy ${money(st.expectancy)}/trade, profit factor ${Number.isFinite(st.profitFactor) ? st.profitFactor.toFixed(2) : '0'} (< ${maxPf})`);
  return { retire: reasons.length > 0, reasons, robust, minTrades, stats: { trades: st.trades, winRate: st.winRate, expectancy: st.expectancy, profitFactor: st.profitFactor, consecLosses: consec, allTimePnl } };
}

export function reviews(limit = 500): Review[] {
  return (getDb().query(`SELECT detail FROM audit_log WHERE action='trade_review' ORDER BY id DESC LIMIT ?`).all(limit) as { detail: string }[]).map((r) => pj(r.detail));
}
const reviewed = (positionId: string) => !!getDb().query(`SELECT 1 FROM audit_log WHERE action='trade_review' AND detail LIKE ?`).get(`%"positionId":"${positionId}"%`);

const queue: string[] = [];
let busy = false;

/** Review one closed position. Retire is immediate; improve runs a walk-forward in the research sandbox. */
export async function reviewTrade(positionId: string, opts: { research?: boolean; backfill?: boolean } = {}): Promise<Review | null> {
  const p = getDb().query(`SELECT * FROM positions WHERE id=? AND status='closed'`).get(positionId) as any;
  if (!p || reviewed(positionId)) return null;
  const [sid, traded] = String(p.strategy).split('@');
  const row = listStrategies().find((s) => s.id === sid);
  // judge the version that trades now: a trade opened before new parameters were applied closes under the old tag, and
  // scoring that old version retired breakout_week on Dec 20 when its current version had no closed trades yet
  const version = row?.version ?? traded;
  const sc = scoreRecord(sid, version, p.closed_at, row?.params);
  const rv: Review = { positionId, strategy: sid, version, asset: p.asset, ts: now(), verdict: 'keep', reasons: [], stats: sc.stats, backfill: opts.backfill };
  // adaptive-v1: the bet size moves on every live trade (backfilled history was replayed by seedSizesFromHistory)
  if (!opts.backfill) rv.size = adaptAfterTrade(sid, p.realized_pnl);
  if (sc.retire) {
    rv.verdict = 'retire'; rv.reasons = sc.reasons;
    if (row && row.stage !== 'retired' && !opts.backfill) {
      setStrategyStage(sid, 'retired', REVIEW_VERSION);
      hub.pushIntel({ type: 'risk', severity: 'warn', title: `${sid} retired after trade on ${p.asset}`, body: sc.reasons.join('; '), assets: [p.asset], source: `${REVIEW_VERSION} trade review`, kind: 'computed' });
    }
  } else if (opts.research !== false && !opts.backfill && strategyById.has(sid)) {
    rv.research = {};
    try {
      const def = strategyById.get(sid)!;
      const hist = await historyForResearch(p.instrument, def.tf, 14);
      if (hist.length < 1500) throw new Error(`only ${hist.length} bars of history`);
      const wf = await runResearch({ kind: 'walkforward', bars: hist, strategyId: sid, folds: 4 }, 6 * 60_000);
      const btId = saveBacktest(sid, 'walk-forward grid (trade review)', p.instrument, def.tf, hist, 'walkforward', wf);
      const oos = wf.oos, best = wf.folds.at(-1)?.params;
      rv.research = { backtestId: btId, oosTrades: oos.trades, oosExpectancy: oos.expectancy, oosPf: oos.profitFactor, proposal: null };
      const changed = best && row && JSON.stringify(best) !== JSON.stringify(row.params);
      const passes = oos.trades >= REVIEW_RULES.oosMinTrades && oos.expectancy > 0 && oos.profitFactor > REVIEW_RULES.oosMinPf && oos.bootstrap?.p05 > REVIEW_RULES.oosMinP05;
      if (changed && passes) {
        const prop = createProposal(REVIEW_VERSION, sid, 'params_update', best, { backtestId: btId, asset: p.asset, oos, combosTried: wf.combosTried, trigger: `trade review of ${positionId}`, note: 'Past performance does not guarantee future results.' });
        rv.research.proposal = prop;
        rv.verdict = 'improve';
        rv.reasons = [`walk-forward found parameters with ${oos.trades} out-of-sample trades, expectancy ${money(oos.expectancy)}, PF ${oos.profitFactor.toFixed(2)}`];
        if (autoDecide(prop, sid, autoApply(), REVIEW_VERSION, 'applied automatically after trade review')) { rv.research.applied = true; rv.reasons.push('applied automatically (auto-apply is on)'); }
        else if (prop) rv.reasons.push(`found on ${p.asset} alone, so it waits for your approval on the BOT page`);
        else rv.reasons.push('the same change is already waiting for your approval on the BOT page');
        if (prop) hub.pushIntel({ type: 'agent', severity: 'notice', title: `${sid}: better parameters found after ${p.asset} trade`, body: rv.reasons.join('; '), assets: [p.asset], source: `${REVIEW_VERSION} trade review`, kind: 'computed' });
      } else {
        rv.reasons = [sc.stats.trades < sc.minTrades ? `only ${sc.stats.trades} trade(s) on v${version}; too few to judge${sc.robust ? ` (a year of history says it works, so it gets ${sc.minTrades})` : ''}` : 'record is not bad enough to retire',
          `research: no parameter set cleared the evidence bar (out-of-sample ${oos.trades} trades, expectancy ${money(Number(oos.expectancy))}, PF ${Number(oos.profitFactor).toFixed(2)})`];
      }
    } catch (e) {
      rv.research = { error: (e as Error).message };
      rv.reasons = [sc.stats.trades < sc.minTrades ? `only ${sc.stats.trades} trade(s) on v${version}; too few to judge` : 'record is not bad enough to retire', `research skipped: ${(e as Error).message}`];
    }
  } else {
    rv.reasons = [sc.stats.trades < sc.minTrades ? `only ${sc.stats.trades} trade(s) on v${version}; too few to judge${sc.robust ? ` (a year of history says it works, so it gets ${sc.minTrades})` : ''}` : 'record is not bad enough to retire'];
    if (opts.backfill) rv.reasons.push('reviewed after the fact (trade closed before reviews existed); no research run');
  }
  if (rv.size) rv.reasons.push(`bet size ${Math.round(rv.size.before * 100)}% → ${Math.round(rv.size.after * 100)}% of normal after a ${p.realized_pnl < 0 ? 'loss' : 'win'}`);
  audit(REVIEW_VERSION, 'trade_review', rv);
  log('info', 'review', `${sid} after ${positionId}: ${rv.verdict} — ${rv.reasons.join('; ')}`);
  return rv;
}

async function drain() {
  if (busy) return;
  busy = true;
  try { while (queue.length) { const id = queue.shift()!; try { await reviewTrade(id); } catch (e) { log('warn', 'review', `review of ${id} failed: ${(e as Error).message}`); } } }
  finally { busy = false; }
}

let started = false;
export function startReviews() {
  if (started) return;
  started = true;
  seedSizesFromHistory();
  paperBus.on('position', (p: any) => { if (p?.status === 'closed') { queue.push(p.id); void drain(); } });
  // trades that closed before this existed get a stats-only verdict, so the journal has no blanks
  const old = getDb().query(`SELECT id FROM positions WHERE status='closed' AND mode='paper' ORDER BY closed_at`).all() as { id: string }[];
  void (async () => { for (const o of old) if (!reviewed(o.id)) await reviewTrade(o.id, { backfill: true }); startupCheck(); })();
}

/** At boot, retire any trading strategy whose current record already meets a retire rule, e.g. because its trades
 *  closed before reviews existed or while AXON was off. A strategy the operator reactivated is judged only on later trades. */
export function startupCheck() {
  const out: { strategy: string; reasons: string[] }[] = [];
  for (const s of listStrategies()) {
    if (s.stage !== 'paper') continue;
    const sc = scoreRecord(s.id, s.version, Infinity, s.params);
    if (!sc.retire) continue;
    setStrategyStage(s.id, 'retired', REVIEW_VERSION);
    audit(REVIEW_VERSION, 'review_startup_retire', { strategy: s.id, version: s.version, reasons: sc.reasons, stats: sc.stats });
    hub.pushIntel({ type: 'risk', severity: 'warn', title: `${s.id} retired: its record meets a retire rule`, body: sc.reasons.join('; '), assets: [], source: `${REVIEW_VERSION} startup check`, kind: 'computed' });
    log('warn', 'review', `${s.id} retired at startup: ${sc.reasons.join('; ')}`);
    out.push({ strategy: s.id, reasons: sc.reasons });
  }
  return out;
}
