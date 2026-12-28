// Shadow trades: every strategy signal (paper, research or retired strategies alike) is followed forward on real closed
// bars as if it had been traded, using shared/shadow.ts (the backtester's fill, exit and cost rules). Nothing is ordered.
// A few real trades a day become dozens of measured outcomes, which answer two questions with live data:
//   1. does each strategy make money after costs, including the ones not allowed to trade yet;
//   2. does each blocking rule (regime filter, score bar, each risk check) save money or cost it.
// Like the backtester, a strategy holds at most one shadow per instrument at a time, so overlapping signals on
// consecutive bars do not inflate the counts.
import { getDb, getSetting, pj } from '../core/db';
import { now, uid } from '../core/util';
import { tfMs, type Timeframe } from '../../shared/timeframes';
import { newShadow, stepShadow, futuresReturn, type Shadow, type ShadowCosts, type FuturesCosts } from '../../shared/shadow';
import { perpFor } from '../core/registry';
import { perps, perpHistory } from '../adapters/krakenfut';
import { tradeStats } from '../../shared/stats';
import type { Candle } from '../../shared/types';
import { EXEC, TIME_EXIT, VENUE, VENUE_FEES } from './exec-config';
import { DEFAULT_BT } from './backtest';
import type { StrategySignal } from './strategies';
import { deepResult, readDeepEvidence, type DeepResult } from './deep-evidence';
import { paramsChangedAt } from './research';

export const SHADOW_VERSION = 'shadow-v1';
// Every shadow is costed both ways: as spot (ret, r_mult: spot fees, borrow on shorts) and as a perpetual future
// (ret_fut, r_mult_fut: futures fees, Kraken funding, no borrow). The venue AXON trades (exec-config.ts) decides which
// one counts for promotion, retirement and bet-size caps; the other is shown for comparison.
const SPOT_FEES = VENUE === 'spot' ? EXEC : VENUE_FEES.spot;
/** Spot costing of a shadow (also the fill rules both costings share). */
export const SHADOW_COSTS: ShadowCosts = {
  style: EXEC.orderStyle, makerFee: SPOT_FEES.makerFee, takerFee: SPOT_FEES.takerFee, slippageBps: DEFAULT_BT.slippageBps,
  borrowPer4h: SPOT_FEES.borrowFeePer4h, ttlBars: DEFAULT_BT.limitTtlBars ?? 1, timeExit: TIME_EXIT,
};
/** Perpetual-futures costing: AXON's own fees when it trades futures; otherwise AXON_FUT_MAKER_FEE / AXON_FUT_TAKER_FEE
 *  or the futures preset. Funding comes from Kraken Futures. */
export const FUTURES_COSTS: FuturesCosts = VENUE === 'futures' ? { makerFee: EXEC.makerFee, takerFee: EXEC.takerFee }
  : { makerFee: Number(process.env.AXON_FUT_MAKER_FEE ?? VENUE_FEES.futures.makerFee), takerFee: Number(process.env.AXON_FUT_TAKER_FEE ?? VENUE_FEES.futures.takerFee) };
type Costed = Pick<Row, 'status' | 'ret'> & { ret_fut?: number | null };
const asFutures = (r: Costed) => ({ status: r.status, ret: r.ret_fut ?? null });
/** A shadow's result at the venue AXON trades. */
const atVenue = (r: Costed) => (VENUE === 'futures' ? asFutures(r) : r);
/** ...and at the other one (comparison only). */
const atOther = (r: Costed) => (VENUE === 'futures' ? r : asFutures(r));

const HOUR = 3_600_000;
/** Sum of Kraken Futures' hourly relative funding rates at each hour boundary in (fromT, toT]. Each hour's rate comes
 *  from Kraken's published history (funding_rates, kept across restarts), else from the 1-minute samples this process
 *  has seen (hours not published yet), else the latest rate stands in and known=false. The samples only reach back to
 *  the last restart, so standing in for older hours used to price them at today's rate without saying so. */
export function fundingSum(asset: string, fromT: number, toT: number): { sum: number; known: boolean } {
  const perp = perpFor(asset);
  if (!perp) return { sum: 0, known: false };
  const first = Math.floor(fromT / HOUR) * HOUR + HOUR;
  if (first > toT) return { sum: 0, known: true };
  const stored = new Map<number, number>();
  try {
    const rows = getDb().query('SELECT t, rate FROM funding_rates WHERE symbol=? AND t>=? AND t<=?').all(perp.native, first, toT) as { t: number; rate: number }[];
    for (const r of rows) stored.set(r.t, r.rate);
  } catch { /* no database open (scripts, some tests): the samples below still count */ }
  const hist = perpHistory.get(perp.id) ?? [];
  const standIn = [perps.get(perp.id)?.fundingRelHourly, hist.at(-1)?.funding].find((x) => Number.isFinite(x)) ?? 0;
  let sum = 0, known = true, k = 0;
  for (let h = first; h <= toT; h += HOUR) {
    const s = stored.get(h);
    if (s !== undefined) { sum += s; continue; }
    while (k < hist.length && hist[k].t <= h) k++; // samples are in time order: hist[k - 1] is the last one at or before h
    if (k > 0 && Number.isFinite(hist[k - 1].funding)) { sum += hist[k - 1].funding; continue; }
    sum += standIn;
    known = false;
  }
  return { sum, known };
}

/** The futures result of a closed shadow, as stored alongside the spot one. */
function futuresScore(s: Shadow, asset: string) {
  if (s.status !== 'closed' || s.entryT === null || s.exitT === null) return { retFut: null, rMultFut: null, funding: null };
  const f = fundingSum(asset, s.entryT, s.exitT);
  const r = futuresReturn(s, SHADOW_COSTS.style, FUTURES_COSTS, f.sum);
  return { retFut: r?.ret ?? null, rMultFut: r?.rMult ?? null, funding: f.known ? f.sum : null };
}

/** Score shadows that closed before futures scoring existed. Their funding is unknown (stored NULL, counted as 0); at
 *  ~0.001%/hour it is tiny next to fees. Returns how many rows were scored. */
export function backfillFuturesScores(): number {
  const db = getDb();
  const rows = db.query("SELECT * FROM shadow_trades WHERE status='closed' AND ret_fut IS NULL").all() as Row[];
  const upd = db.query('UPDATE shadow_trades SET ret_fut=?, r_mult_fut=?, funding=NULL WHERE id=?');
  let n = 0;
  db.transaction(() => {
    for (const r of rows) {
      const fr = futuresReturn(toShadow(r), SHADOW_COSTS.style, FUTURES_COSTS, 0);
      if (fr) { upd.run(fr.ret, fr.rMult, r.id); n++; }
    }
  })();
  return n;
}

/** A research or retired strategy goes live only with forward (shadow) and historical (walk-forward) evidence. */
export const PROMOTION_RULES = { minTrades: 30, minProfitFactor: 1.15, lookbackDays: 21, minResearchAssets: 3 };
/** The other direction: research evidence can shrink a live strategy's bets. A strategy whose pooled walk-forward loses
 *  after costs (profit factor below 1 over enough out-of-sample trades on enough coins) trades at the minimum size, so
 *  it keeps producing live evidence while each mistake costs a quarter as much. Forward evidence overrules history:
 *  the shadow record that would promote a strategy (PROMOTION_RULES) lifts the cap. It never raises any size. */
export const EVIDENCE_RULES = { minResearchAssets: 3, minResearchTrades: 100, maxProfitFactor: 1, cap: 0.25 };
/** And back out: a trading strategy is retired when its forward shadow record since it was approved clearly loses after
 *  costs (at least minTrades finished, negative average, profit factor below maxProfitFactor) and research does not say
 *  it wins. Shadow trades count, not just paper trades, because the risk gate and the size caps keep a losing
 *  strategy's real trades few and small, so its paper record alone fills up too slowly to catch it. */
export const DEMOTION_RULES = { minTrades: 15, maxProfitFactor: 0.8, lookbackDays: 21 };
/**
 * Long-history evidence (deep-evidence.ts: a year of 5m/15m bars or two years of 1h, split in halves, against random
 * entries) outweighs three weeks of shadow trades, so it shortcuts both rules:
 *  - robust (makes money in both halves and beats random entries): promoted at once unless at least
 *    vetoShadowTrades forward shadow trades already average a loss; retired only after robustMinTrades losing ones;
 *  - negative (loses in both halves): never promoted, and retired unless its forward shadow record clearly wins
 *    (the PROMOTION_RULES bar).
 */
export const DEEP_RULES_USE = { vetoShadowTrades: 5, robustMinTrades: 30 };
type StratRef = { id: string; stage: string; approved_at: number; params?: Record<string, number> | null; approved_by?: string | null };
/** Who switched a strategy off, when only the operator may switch it back on: the operator themself, or the trade review
 *  (review.ts). A08 retirements are not on this list: A08 may bring back what it retired, on fresh evidence. */
export const heldBy = (s: { stage: string; approved_by?: string | null }) =>
  s.stage !== 'paper' && (s.approved_by === 'operator' || s.approved_by?.startsWith('review-')) ? s.approved_by! : null;
/** Profit factor for the rules: a record with wins and no losses has none (x/0), which counts as unbeatable, not as 0. */
const pfOf = (sh: { profitFactor: number | null; wins: number; closed: number }) => sh.profitFactor ?? (sh.wins > 0 && sh.wins === sh.closed ? Infinity : 0);
/** The deep verdict in a few words, for decisions and the BOT page. */
export const deepBrief = (d: DeepResult | null) => (d ? { verdict: d.verdict, reason: d.reason, halves: d.halves.map((h) => ({ n: h.n, avgR: h.avgR })),
  edge: d.edge, pf: d.all.pf, positiveCoins: d.positiveCoins, coins: d.coins, from: d.from, to: d.to } : null);
/** Signals the market breadth gate held back (market-gate.ts) are still followed and shown, but they don't count toward
 *  promotion, retirement or bet-size caps: the strategy never takes them, so a long falling market would otherwise
 *  retire a strategy for trades the gate kept it out of. Every other blocker still counts, as before. */
const COUNTS = "AND COALESCE(blocked_by, '') != 'market_breadth'";
const GAP_BARS = 3; // a hole this many bars wide in the bar store voids the shadow instead of guessing through it

interface Row {
  id: string; ts: number; strategy: string; strategy_id: string; stage: string; instrument: string; asset: string; tf: string;
  direction: 'long' | 'short'; signal_t: number; ref: number; stop: number; target: number; max_bars: number; candidate_id: string | null;
  outcome: string | null; blocked_by: string | null; status: string; waited: number; held: number; last_bar_t: number;
  entry_t: number | null; entry: number | null; entry_fee: number; exit_t: number | null; exit: number | null; exit_reason: string | null;
  ret: number | null; r_mult: number | null; ret_fut?: number | null; r_mult_fut?: number | null; funding?: number | null; lock_stop?: number | null;
}

const toShadow = (r: Row): Shadow => ({
  direction: r.direction, ref: r.ref, stop: r.stop, target: r.target, maxBars: r.max_bars, lockStop: r.lock_stop ?? null, status: r.status as Shadow['status'],
  waited: r.waited, entryT: r.entry_t, entry: r.entry, entryFee: r.entry_fee ?? 0, held: r.held, exitT: r.exit_t, exit: r.exit,
  exitReason: r.exit_reason, ret: r.ret, rMult: r.r_mult,
});

/** Start following a signal. Returns null when this strategy already follows one on this instrument. */
export function openShadow(o: { strategy: string; strategyId: string; stage: string; instrument: string; asset: string; tf: string; sig: StrategySignal }): string | null {
  const db = getDb();
  if (db.query("SELECT 1 FROM shadow_trades WHERE strategy_id=? AND instrument=? AND status IN ('pending','open')").get(o.strategyId, o.instrument)) return null;
  const s = newShadow(o.sig);
  const id = uid('sh');
  const shadowOnly = o.stage !== 'paper';
  db.query(`INSERT INTO shadow_trades (id, ts, strategy, strategy_id, stage, instrument, asset, tf, direction, signal_t, ref, stop, target, max_bars,
    outcome, blocked_by, status, waited, held, last_bar_t, entry_fee, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(id, now(), o.strategy, o.strategyId, o.stage, o.instrument, o.asset, o.tf, s.direction, o.sig.barTime, s.ref, s.stop, s.target, s.maxBars,
      shadowOnly ? 'shadow_only' : null, shadowOnly ? `stage:${o.stage}` : null, s.status, 0, 0, o.sig.barTime, 0, now());
  return id;
}

/** What the live bot did with the signal, read back from its candidate (and order) rows. */
export function classifyCandidate(candidateId: string | null): { outcome: string; blockedBy: string | null } {
  if (!candidateId) return { outcome: 'blocked', blockedBy: 'not_routed' };
  const db = getDb();
  const c = db.query('SELECT status, reasons, order_id FROM candidates WHERE id=?').get(candidateId) as { status: string; reasons: string; order_id: string | null } | null;
  if (!c) return { outcome: 'blocked', blockedBy: 'not_routed' };
  if (c.status === 'ordered') return { outcome: 'traded', blockedBy: null };
  if (c.status === 'expired') return { outcome: 'blocked', blockedBy: 'expired' };
  if (c.status === 'risk_rejected') {
    const o = c.order_id ? db.query('SELECT reject_reason FROM orders WHERE id=?').get(c.order_id) as { reject_reason: string | null } | null : null;
    const checks = [...String(o?.reject_reason ?? '').matchAll(/(?:^|; )([a-z_]+):/g)].map((m) => m[1]);
    return { outcome: 'blocked', blockedBy: `risk:${checks.length ? checks.join('+') : 'unknown'}` };
  }
  let reject = '';
  try { reject = String(JSON.parse(c.reasons)?.reject ?? ''); } catch { /* malformed reasons: leave unclassified */ }
  if (reject.startsWith('market_breadth')) return { outcome: 'blocked', blockedBy: 'market_breadth' };
  if (reject.startsWith('regime_mismatch')) return { outcome: 'blocked', blockedBy: 'regime' };
  if (reject.startsWith('score ')) return { outcome: 'blocked', blockedBy: 'score' };
  if (reject.startsWith('no valid book')) return { outcome: 'blocked', blockedBy: 'no_book' };
  if (reject.startsWith('price ')) return { outcome: 'blocked', blockedBy: 'price_moved' };
  return { outcome: 'blocked', blockedBy: reject ? reject.split(':')[0].replace(/\s+/g, '_').slice(0, 40) : c.status };
}

export function markShadow(id: string | null, candidateId: string | null) {
  if (!id) return;
  const { outcome, blockedBy } = classifyCandidate(candidateId);
  getDb().query('UPDATE shadow_trades SET candidate_id=?, outcome=?, blocked_by=?, updated_at=? WHERE id=?').run(candidateId, outcome, blockedBy, now(), id);
}

/** Step every active shadow on (asset, tf) through the closed bars it has not seen yet. Returns how many closed. */
export function advanceShadows(asset: string, tf: Timeframe, store: Candle[]): number {
  const db = getDb();
  const rows = db.query("SELECT * FROM shadow_trades WHERE status IN ('pending','open') AND asset=? AND tf=?").all(asset, tf) as Row[];
  if (!rows.length || !store.length) return 0;
  const step = tfMs(tf);
  const upd = db.query(`UPDATE shadow_trades SET status=?, waited=?, held=?, last_bar_t=?, entry_t=?, entry=?, entry_fee=?, exit_t=?, exit=?, exit_reason=?,
    ret=?, r_mult=?, ret_fut=?, r_mult_fut=?, funding=?, lock_stop=?, updated_at=? WHERE id=?`);
  let closed = 0;
  for (const r of rows) {
    let s = toShadow(r), last = r.last_bar_t, voided = false;
    for (const b of store) {
      if (b.t <= last) continue;
      if (b.t - last > GAP_BARS * step) { voided = true; break; }
      s = stepShadow(s, b, SHADOW_COSTS);
      last = b.t;
      if (s.status === 'closed' || s.status === 'missed') break;
    }
    const status = voided ? 'void' : s.status;
    if (status === 'closed') closed++;
    const fut = status === 'closed' ? futuresScore(s, r.asset) : { retFut: null, rMultFut: null, funding: null };
    upd.run(status, s.waited, s.held, last, s.entryT, s.entry, s.entryFee, s.exitT, s.exit, voided ? 'data_gap' : s.exitReason, s.ret, s.rMult,
      fut.retFut, fut.rMultFut, fut.funding, s.lockStop ?? null, now(), r.id);
  }
  return closed;
}

type Stats = { signals: number; closed: number; missed: number; open: number; wins: number; winRate: number | null; avgRet: number | null; profitFactor: number | null; sumRet: number };
function summarize(rows: Pick<Row, 'status' | 'ret'>[]): Stats {
  const rets = rows.filter((r) => r.status === 'closed' && r.ret !== null).map((r) => r.ret!);
  const st = tradeStats(rets);
  const fin = (x: number) => (Number.isFinite(x) ? x : null);
  return {
    signals: rows.length, closed: rets.length, missed: rows.filter((r) => r.status === 'missed').length,
    open: rows.filter((r) => r.status === 'open' || r.status === 'pending').length, wins: st.wins,
    winRate: fin(st.winRate), avgRet: fin(st.expectancy), profitFactor: st.profitFactor === Infinity ? null : fin(st.profitFactor), sumRet: st.net,
  };
}

/** Walk-forward results pooled across coins: the latest run per instrument in the last 14 days. */
export function pooledResearch(strategyId: string) {
  // Only the newest walk-forward per coin, newest coin first (the order the sums were always added in). The backtests_latest
  // index finds each coin's latest row without reading the older ~5 KB result blobs, which used to be parsed and discarded.
  const rows = getDb().query(`SELECT b.instrument, b.result FROM backtests b
      JOIN (SELECT instrument, MAX(ts) AS mts FROM backtests WHERE strategy_id=?1 AND kind='walkforward' AND ts > ?2 GROUP BY instrument) m
        ON b.strategy_id=?1 AND b.kind='walkforward' AND b.instrument IS m.instrument AND b.ts=m.mts
      ORDER BY m.mts DESC`)
    .all(strategyId, now() - 14 * 86_400_000) as { instrument: string; result: string }[];
  const seen = new Set<string>();
  let trades = 0, gp = 0, gl = 0;
  for (const r of rows) {
    if (seen.has(r.instrument)) continue;
    seen.add(r.instrument);
    try {
      const o = JSON.parse(r.result)?.oos;
      if (!o) continue;
      trades += Number(o.trades) || 0; gp += Number(o.grossProfit) || 0; gl += Number(o.grossLoss) || 0;
    } catch { /* skip unreadable result */ }
  }
  return { assets: seen.size, trades, profitFactor: gl > 0 ? gp / gl : null, expectancy: trades ? (gp - gl) / trades : null };
}

/** Research/retired strategies that have earned a place: forward shadow evidence since their last stage or parameter change, plus
 *  positive walk-forward results pooled across several coins. */
export interface EvidenceCap { cap: number; reason: string | null; research: ReturnType<typeof pooledResearch>; shadow: Stats | null }
/** Bet-size cap from research and shadow evidence (see EVIDENCE_RULES). cap is 1 when no cap applies. */
export function evidenceSizeCap(strategyId: string): EvidenceCap {
  const id = strategyId.split('@')[0];
  const E = EVIDENCE_RULES, R = PROMOTION_RULES;
  const wf = pooledResearch(id);
  // the live parameters, so a result for parameters research has since replaced doesn't lift or impose the cap
  const live = getDb().query('SELECT params FROM strategies WHERE id=?').get(id) as { params: string | null } | null;
  const deep = deepResult(id, pj<Record<string, number> | undefined>(live?.params ?? null, undefined));
  // a result for parameters research has since replaced: an old "wins" no longer lifts the cap, but an old "loses"
  // keeps it until the re-check lands (as promotionStatus waits), rather than the strategy counting as never measured
  const old = deep ? null : readDeepEvidence()?.results[id] ?? null;
  if (deep?.verdict === 'robust') return { cap: 1, reason: null, research: wf, shadow: null };
  const loses = deep?.verdict === 'negative' ? deep : old?.verdict === 'negative' ? old : null;
  if (loses) return { cap: E.cap, reason: `a year of history says it loses (${loses.reason}${loses === old ? '; re-checking its new parameters' : ''}); bets capped at ${E.cap * 100}%`, research: wf, shadow: null };
  const losing = wf.assets >= E.minResearchAssets && wf.trades >= E.minResearchTrades && wf.profitFactor !== null && wf.profitFactor < E.maxProfitFactor;
  if (!losing) return { cap: 1, reason: null, research: wf, shadow: null };
  const rows = getDb().query(`SELECT status, ret, ret_fut FROM shadow_trades WHERE strategy_id=? AND ts > ? AND status IN ('closed','missed','open','pending') ${COUNTS}`)
    .all(id, now() - R.lookbackDays * 86_400_000) as Costed[];
  const sh = summarize(rows.map(atVenue));
  const history = `walk-forward PF ${wf.profitFactor!.toFixed(2)} over ${wf.trades} out-of-sample trades on ${wf.assets} coins`;
  if (sh.closed >= R.minTrades && pfOf(sh) >= R.minProfitFactor && (sh.avgRet ?? 0) > 0) {
    return { cap: 1, reason: `${history}, but ${sh.closed} recent shadow trades are profitable (PF ${sh.profitFactor!.toFixed(2)}), so no cap`, research: wf, shadow: sh };
  }
  return { cap: E.cap, reason: `research says it loses after costs (${history}); bets capped at ${E.cap * 100}% until shadow trades prove otherwise`, research: wf, shadow: sh };
}

export function promotionStatus(strategies: StratRef[]) {
  const db = getDb();
  const R = PROMOTION_RULES;
  return strategies.filter((s) => s.stage === 'research' || s.stage === 'retired').map((s) => {
    // only trades taken with the current parameters: an average over several settings describes none of them
    const since = Math.max(s.approved_at ?? 0, paramsChangedAt(s.id), now() - R.lookbackDays * 86_400_000);
    const rows = db.query(`SELECT status, ret, ret_fut FROM shadow_trades WHERE strategy_id=? AND ts > ? AND status IN ('closed','missed','open','pending') ${COUNTS}`).all(s.id, since) as Costed[];
    const sh = summarize(rows.map(atVenue));
    const wf = pooledResearch(s.id);
    const deep = deepResult(s.id, s.params);
    // A year-long result exists, but for parameters research has since replaced. deep-refresh.ts re-checks it within an A08
    // cycle or two; until then it is not treated as unmeasured (Dec 11-16: four strategies whose history loses went live
    // this way for 5-25 minutes, then were retired when the re-check came back).
    const deepPending = !deep && !!readDeepEvidence()?.results[s.id];
    const held = heldBy(s);
    const shadowLoses = sh.closed >= DEEP_RULES_USE.vetoShadowTrades && (sh.avgRet ?? 0) < 0;
    const standard = sh.closed >= R.minTrades && pfOf(sh) >= R.minProfitFactor && (sh.avgRet ?? 0) > 0
      && wf.assets >= R.minResearchAssets && (wf.expectancy ?? 0) > 0;
    const path: 'fast' | 'standard' | 'blocked' | 'pending' = held || deep?.verdict === 'negative' ? 'blocked'
      : deep?.verdict === 'robust' ? 'fast' : deepPending ? 'pending' : 'standard';
    // A08 retired it on its forward record: the year-long result alone doesn't bring it straight back (retiring resets
    // approved_at, which emptied the veto window), so fresh shadow trades since then must average a win first.
    const comeback = s.stage === 'retired';
    const fastOk = comeback ? sh.closed >= DEEP_RULES_USE.vetoShadowTrades && (sh.avgRet ?? 0) > 0 : !shadowLoses;
    const ready = path === 'fast' ? fastOk : path === 'standard' ? standard : false;
    const why = held ? `switched off by ${held === 'operator' ? 'you' : `the trade review (${held})`}; only you can switch it back on`
      : path === 'fast' ? `a year of history: ${deep!.reason}${fastOk ? '' : comeback
        ? `; retired on its forward record, so it waits for ${DEEP_RULES_USE.vetoShadowTrades} new shadow trades that average a win (${sh.closed} so far)`
        : `; held back: ${sh.closed} shadow trades average a loss`}`
      : path === 'blocked' ? `blocked: ${deep!.reason}`
      : path === 'pending' ? 'its parameters changed; waiting for the year-long re-check'
      : `${sh.closed} shadow trades, PF ${sh.profitFactor?.toFixed(2) ?? '—'}; walk-forward PF ${wf.profitFactor?.toFixed(2) ?? '—'} on ${wf.assets} coins`;
    return { id: s.id, stage: s.stage, shadow: sh, research: wf, deep: deepBrief(deep), path, ready, why };
  });
}

/** Trading strategies whose shadow record since approval meets DEMOTION_RULES (demote: true) and why. */
export function demotionStatus(strategies: StratRef[]) {
  const db = getDb();
  const D = DEMOTION_RULES;
  return strategies.filter((s) => s.stage === 'paper').map((s) => {
    const since = Math.max(s.approved_at ?? 0, now() - D.lookbackDays * 86_400_000);
    const rows = db.query(`SELECT status, ret, ret_fut FROM shadow_trades WHERE strategy_id=? AND ts > ? AND status IN ('closed','missed','open','pending') ${COUNTS}`).all(s.id, since) as Costed[];
    const sh = summarize(rows.map(atVenue));
    const wf = pooledResearch(s.id);
    const researchSaysWins = wf.assets >= PROMOTION_RULES.minResearchAssets && (wf.expectancy ?? 0) > 0;
    const deep = deepResult(s.id, s.params);
    const P = PROMOTION_RULES;
    const shadowWins = sh.closed >= P.minTrades && pfOf(sh) >= P.minProfitFactor && (sh.avgRet ?? 0) > 0;
    const losing = sh.closed >= (deep?.verdict === 'robust' ? DEEP_RULES_USE.robustMinTrades : D.minTrades) && (sh.avgRet ?? 0) < 0 && pfOf(sh) < D.maxProfitFactor;
    const shadowLine = `${sh.closed} shadow trades since approval average ${((sh.avgRet ?? 0) * 100).toFixed(2)}%/trade at ${VENUE} costs, profit factor ${pfOf(sh).toFixed(2)}`;
    if (deep?.verdict === 'negative') {
      return { id: s.id, stage: s.stage, shadow: sh, research: wf, deep: deepBrief(deep), demote: !shadowWins, reason: `a year of history says it loses: ${deep.reason}; ${shadowLine}` };
    }
    const reason = `${shadowLine} (< ${D.maxProfitFactor})` + (wf.assets ? `; walk-forward PF ${wf.profitFactor?.toFixed(2) ?? '—'} on ${wf.assets} coins` : '');
    return { id: s.id, stage: s.stage, shadow: sh, research: wf, deep: deepBrief(deep), demote: losing && (deep?.verdict === 'robust' || !researchSaysWins), reason };
  });
}

export interface GateSide {
  signals: number; closed: number; wins: number; sumR: number; avgR: number | null; open: number;
  /** open shadows marked at the latest price, summed; null when none of them has a price yet (just after a restart) */
  openR: number | null; openMarked: number; missed: number;
  /** held-back shadows left out because the bot already held that coin (one position per coin): another held-back
   *  setup it would have taken first, or a real position */
  overlap: number;
}
/**
 * The market breadth gate's record (market-gate.ts), from the first signal it held back: the live-strategy setups it
 * stopped, followed as if taken, next to the setups it let through (routed to an order, or on the demo, which places
 * none, ready to be; one coin can then count twice) over the same days. Both sides
 * are shadow results (same fills and costs) in R at the venue AXON trades, so they compare like for like; the let-through
 * side can differ a little from the TRADES page (an order that rested unfilled, a shadow voided on a data gap).
 * The bot holds one position per coin (risk.ts already_holding), so a held-back setup whose entry falls while the bot
 * held the coin, through an earlier held-back setup or a real position, is left out rather than counted twice.
 * Open shadows are marked at the latest price, as on the Today table. Read-only: the gate never looks at this.
 */
export function gateRecord(price: (instrument: string) => number | null): { since: number; held: GateSide; taken: GateSide } | null {
  const db = getDb();
  const first = db.query("SELECT MIN(ts) AS t FROM shadow_trades WHERE blocked_by='market_breadth'").get() as { t: number | null } | null;
  if (!first?.t) return null;
  const rows = db.query("SELECT * FROM shadow_trades WHERE ts >= ? AND status != 'void' AND (blocked_by IN ('market_breadth','signals_only') OR outcome='traded')")
    .all(first.t) as Row[];
  const closedR = (r: Row) => (VENUE === 'futures' ? r.r_mult_fut ?? r.r_mult : r.r_mult);
  const markR = (r: Row) => {
    const p = price(r.instrument), short = r.direction === 'short';
    const risk = r.entry == null ? 0 : short ? r.stop - r.entry : r.entry - r.stop;
    return p == null || r.entry == null || !(risk > 0) ? null : (short ? r.entry - p : p - r.entry) / risk;
  };
  const side = (rs: Row[], overlap = 0): GateSide => {
    const closed = rs.filter((r) => r.status === 'closed').map(closedR).filter((x): x is number => x != null && Number.isFinite(x));
    const marks = rs.filter((r) => r.status === 'open').map(markR).filter((x): x is number => x != null && Number.isFinite(x));
    const sumR = closed.reduce((a, x) => a + x, 0);
    return {
      signals: rs.length, closed: closed.length, wins: closed.filter((x) => x > 0).length, sumR, avgR: closed.length ? sumR / closed.length : null,
      open: rs.filter((r) => r.status === 'open' || r.status === 'pending').length,
      openR: marks.length ? marks.reduce((a, x) => a + x, 0) : null, openMarked: marks.length,
      missed: rs.filter((r) => r.status === 'missed').length, overlap,
    };
  };
  // one position per coin: walk the held-back fills in entry order and keep one only if the coin was free at its entry
  const held = rows.filter((r) => r.blocked_by === 'market_breadth');
  const posQ = db.query('SELECT opened_at, closed_at FROM positions WHERE instrument=? AND opened_at <= ? AND (closed_at IS NULL OR closed_at > ?) LIMIT 1');
  const busy = new Map<string, { from: number; to: number }[]>();
  const kept: Row[] = [];
  let overlap = 0;
  for (const r of [...held].sort((x, y) => (x.entry_t ?? x.ts) - (y.entry_t ?? y.ts))) {
    if (r.entry_t == null) { kept.push(r); continue; } // never filled (pending or missed): it held nothing
    const t = r.entry_t;
    if ((busy.get(r.instrument) ?? []).some((w) => t >= w.from && t < w.to) || posQ.get(r.instrument, t, t)) { overlap++; continue; }
    kept.push(r);
    const w = busy.get(r.instrument) ?? [];
    w.push({ from: t, to: r.exit_t ?? Infinity });
    busy.set(r.instrument, w);
  }
  return { since: first.t, held: side(kept, overlap), taken: side(rows.filter((r) => r.blocked_by !== 'market_breadth')) };
}

/** Everything the BOT page shows: totals, per strategy, per blocking rule, and the latest shadows. */
export function shadowStats(days = 7, stages: Map<string, { stage: string; approved_at: number; params?: Record<string, number> | null; approved_by?: string | null }> = new Map()) {
  const db = getDb();
  const rows = db.query("SELECT * FROM shadow_trades WHERE ts > ? AND status != 'void'").all(now() - days * 86_400_000) as Row[];
  const group = (key: (r: Row) => string | null) => {
    const m = new Map<string, Row[]>();
    for (const r of rows) { const k = key(r); if (!k) continue; const g = m.get(k); if (g) g.push(r); else m.set(k, [r]); }
    return m;
  };
  // main figures at the venue AXON trades; `other` is the same trades at the other venue's costs (comparison only)
  const main = (rs: Row[]) => summarize(rs.map(atVenue));
  const other = (rs: Row[]) => summarize(rs.map(atOther));
  const byStrategy = [...group((r) => r.strategy_id)].map(([id, rs]) => ({ id, stage: stages.get(id)?.stage ?? rs[0].stage, tf: rs[0].tf, ...main(rs), other: other(rs), research: pooledResearch(id),
    deep: deepBrief(deepResult(id, stages.get(id)?.params)) }))
    .sort((a, b) => b.signals - a.signals);
  const byBlock = [...group((r) => (r.outcome === 'blocked' ? r.blocked_by : r.outcome === 'traded' ? 'traded' : null))].map(([rule, rs]) => ({ rule, ...main(rs) }))
    .sort((a, b) => b.signals - a.signals);
  const recent = db.query("SELECT id, ts, strategy_id, instrument, tf, direction, outcome, blocked_by, status, entry, exit, exit_reason, ret, r_mult, exit_t FROM shadow_trades ORDER BY ts DESC LIMIT 40").all();
  const list = [...stages].map(([id, v]) => ({ id, ...v }));
  const promo = promotionStatus(list);
  const futCosts = { ...SHADOW_COSTS, makerFee: FUTURES_COSTS.makerFee, takerFee: FUTURES_COSTS.takerFee, borrowPer4h: 0 };
  return {
    asOf: now(), days, version: SHADOW_VERSION, venue: VENUE, otherVenue: VENUE === 'futures' ? 'spot' : 'futures',
    costs: VENUE === 'futures' ? futCosts : SHADOW_COSTS, otherCosts: VENUE === 'futures' ? SHADOW_COSTS : futCosts,
    rules: PROMOTION_RULES, demotionRules: DEMOTION_RULES, autoApply: getSetting<boolean>('review_auto_apply', false),
    totals: main(rows), totalsOther: other(rows), blocked: main(rows.filter((r) => r.outcome === 'blocked')), traded: main(rows.filter((r) => r.outcome === 'traded')),
    byStrategy, byBlock, promotion: promo, demotion: demotionStatus(list), recent,
  };
}
