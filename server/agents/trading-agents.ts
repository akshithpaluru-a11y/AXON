// Trading agents: A03 quant (signals), A06 risk (deterministic gate + portfolio monitor), A07 execution
// (the ONLY agent that can reach the paper engine), A08 research (walk-forward in a sandbox, proposals only),
// A09 orchestrator (transparent, versioned scoring). No trade is forced: if nothing qualifies, nothing trades.
import { register, agentBus } from './runtime';
import { shared } from './state';
import { barBus, bars, lastBarAge } from '../analytics/bars';
import { computeFeatures } from '../analytics/features';
import { hub } from '../market/hub';
import { getDb, getSetting, setSetting, j } from '../core/db';
import { isDemo, now, sha, uid, log } from '../core/util';
import { primaryId, ASSET_IDS } from '../core/registry';
import { historyForResearch } from '../market/candles';
import { strategyById, type StrategySignal } from '../trading/strategies';
import { WINDOW } from '../trading/backtest';
import { paper, paperBus, PAPER_CONFIG } from '../trading/paper';
import { listStrategies, paperApproved, runResearch, saveBacktest, createProposal, autoDecide, setStrategyStage, researchRestUntil, paramCooldownActive, type StrategyRow } from '../trading/research';
import { openShadow, markShadow, advanceShadows, promotionStatus, demotionStatus, pooledResearch, backfillFuturesScores } from '../trading/shadow';
import { maybeRefreshDeep } from '../trading/deep-refresh';
import { recentNews } from './news';
import { remember } from './memory';
import { A08label } from './intel-agents';
import { tfMs } from '../../shared/timeframes';
import { signalTiming, lateGraceMs } from '../trading/late-signal';
import { marketBreadth, gateEntry, MARKET_GATE } from '../trading/market-gate';

/** v5 (Dec 24 2026): venues are compared by current quotes, not by a last trade that can be hours old */
export const SCORING_VERSION = 'orch-v5';
export const SCORE_THRESHOLD = 60;
export const SCORING_RULES = [
  `market breadth: HOLD BACK longs unless ${MARKET_GATE.minAbove50 * 100}% of coins close above their 50-day average, and shorts unless fewer do (market_breadth)`,
  'base 50',
  '+15 strategy regime matches current trend regime; otherwise REJECT (regime_mismatch)',
  '+10 multi-timeframe trend aligned with the trade (up for longs, down for shorts); -15 aligned against it',
  '-15 high-impact news against the trade in the last 2h (negative for longs, positive for shorts)',
  '+5 book imbalance within 50 bps leaning with the trade (> +0.2 bids for longs, < -0.2 for shorts); -5 leaning against',
  '-10 spread > 8 bps',
  '+5 5m volume z-score > 2',
  '-10 any venue deviates > 25 bps from cross-venue median',
  '-10 degraded feature quality; REJECT if insufficient',
  `threshold ${SCORE_THRESHOLD}; signal TTL from risk policy; one order per (strategy, instrument, bar)`,
];

interface Scored { score: number; parts: { rule: string; delta: number }[]; reject: string | null }

export function scoreSignal(asset: string, s: { regimes: string[] }, direction: 'long' | 'short' = 'long'): Scored {
  const short = direction === 'short';
  const parts: Scored['parts'] = [{ rule: 'base', delta: 50 }];
  const f = shared.features.get(asset) ?? computeFeatures(asset);
  const r = shared.regimes.get(asset);
  if (f.quality === 'insufficient') return { score: 0, parts, reject: `insufficient data: ${f.issues.join(', ')}` };
  if (!r || !s.regimes.includes(r.trend)) return { score: 0, parts, reject: `regime_mismatch: ${r?.trend ?? 'unknown'} not in [${s.regimes.join(', ')}]` };
  parts.push({ rule: `regime ${r.trend}`, delta: 15 });
  const tv = shared.tech.get(asset);
  const withTrend = short ? 'down' : 'up', against = short ? 'up' : 'down';
  if (tv?.aligned === withTrend) parts.push({ rule: `MTF aligned ${withTrend}`, delta: 10 });
  else if (tv?.aligned === against) parts.push({ rule: `MTF aligned ${against} (against the ${direction})`, delta: -15 });
  const bad = recentNews(50, asset).filter((n) => n.impact === 'high' && (short ? n.sentiment > 0.2 : n.sentiment < -0.2) && n.published_at > now() - 2 * 3600_000);
  if (bad.length) parts.push({ rule: `${short ? 'positive' : 'negative'} high-impact news: ${bad[0].title.slice(0, 80)}`, delta: -15 });
  if (f.imbalance50 !== null) {
    const lean = short ? -f.imbalance50 : f.imbalance50; // > 0 means the book leans with the trade
    if (lean > 0.2) parts.push({ rule: `${short ? 'ask' : 'bid'} imbalance ${f.imbalance50.toFixed(2)}`, delta: 5 });
    else if (lean < -0.2) parts.push({ rule: `${short ? 'bid' : 'ask'} imbalance ${f.imbalance50.toFixed(2)} (against the ${direction})`, delta: -5 });
  }
  if (f.spreadBps !== null && f.spreadBps > 8) parts.push({ rule: `spread ${f.spreadBps.toFixed(1)} bps`, delta: -10 });
  if (f.volZ5m > 2) parts.push({ rule: `volume z ${f.volZ5m.toFixed(1)}`, delta: 5 });
  const dev = Math.max(0, ...Object.values(f.venueDevBps).map(Math.abs));
  if (dev > 25) parts.push({ rule: `venue deviation ${dev.toFixed(0)} bps`, delta: -10 });
  if (f.quality === 'degraded') parts.push({ rule: `degraded data: ${f.issues.join(', ')}`, delta: -10 });
  return { score: parts.reduce((a, p) => a + p.delta, 0), parts, reject: null };
}

function recordCandidate(c: { instrument: string; strategy: string; direction: 'long' | 'short'; score: number; status: string; reasons: unknown; evidence: unknown; costs?: unknown; expiresAt: number; regime?: string; orderId?: string }) {
  const id = uid('c');
  getDb().query('INSERT INTO candidates (id, ts, instrument, strategy, direction, score, status, reasons, evidence, costs, expires_at, order_id, regime) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
    .run(id, now(), c.instrument, c.strategy, c.direction, c.score, c.status, j(c.reasons), j(c.evidence), j(c.costs ?? null), c.expiresAt, c.orderId ?? null, c.regime ?? null);
  return id;
}

export const A03 = register({
  id: 'A03-quant', name: 'Quant Strategy', role: 'Evaluates approved, versioned strategies on each closed 5m, 15m and 1h bar (same code path as backtests)',
  kind: 'deterministic', tools: ['get_bars', 'evaluate_strategy', 'write_signal'], dataSources: ['Coinbase official 5m/15m/1h bars'],
  intervalMs: null, timeoutMs: 10_000, canTrade: false,
});

export const A06 = register({
  id: 'A06-risk', name: 'Risk Management', role: 'Independent deterministic pre-trade gate and continuous portfolio monitor; can block, cannot trade',
  kind: 'deterministic', tools: ['evaluate_risk', 'portfolio_state'], dataSources: ['paper ledger', 'live books', 'risk policy'],
  intervalMs: 30_000, timeoutMs: 10_000, canTrade: false,
  async run() {
    const e = paper.equity();
    const p = paper.policy;
    const dd = paper.peakEquity > 0 ? 1 - e.equity / paper.peakEquity : 0;
    const gross = e.equity > 0 ? e.exposure / e.equity : 0;
    const warn: string[] = [];
    if (dd > p.maxDrawdownPct * 0.75) warn.push(`drawdown ${(dd * 100).toFixed(2)}% nearing limit ${(p.maxDrawdownPct * 100).toFixed(1)}%`);
    if (gross > p.maxGrossExposurePct * 0.9) warn.push(`gross exposure ${(gross * 100).toFixed(1)}% near limit`);
    for (const w of warn) hub.pushIntel({ type: 'risk', severity: 'warn', title: w, assets: [], source: 'A06 risk monitor', kind: 'computed' });
    return { summary: `equity ${e.equity.toFixed(2)}; gross ${(gross * 100).toFixed(1)}%; dd ${(dd * 100).toFixed(2)}%; ${paper.positions.size} open; kill=${paper.killed}${warn.length ? '; ' + warn.join('; ') : ''}` };
  },
});

export const A07 = register({
  id: 'A07-execution', name: 'Execution', role: 'Sole agent permitted to submit to the PAPER engine; manages stops, targets and time stops on live books',
  kind: 'deterministic', tools: ['paper_submit', 'paper_exit', 'monitor_positions'], dataSources: ['Coinbase L2 book (live)'],
  intervalMs: 60_000, timeoutMs: 15_000, canTrade: true,
  async run() {
    const lat = [...paper.latency].sort((a, b) => a - b);
    paper.snapshotEquity();
    return { summary: `${paper.positions.size} open paper position(s); fill latency p50 ${lat[Math.floor(lat.length / 2)] ?? '—'} ms; equity snapshot stored` };
  },
});

let researchCursor = 0;
/** History per timeframe: enough bars (>= 1500) for four walk-forward folds on each. */
const RESEARCH_DAYS: Record<string, number> = { '5m': 14, '15m': 30, '1h': 120 };
/** Each cycle walk-forwards as many strategy x coin pairs as fit in this much wall time, waiting out the CPU budget's
 *  rest (RESEARCH_DUTY) after every job, about 270 a cycle: every strategy on every coin is re-tested each hour, where
 *  one pair per cycle took a day and a half. Kept well under the agent's timeout, since one pair can still take a while
 *  when it has to fetch history. */
export const RESEARCH_BATCH_MS = 120_000;
/** Each strategy x coin pair is re-tested at most this often: an hour adds 12 bars to the 4,032 of a 5m walk-forward, so
 *  testing more often learns next to nothing and only grows the database. A full sweep takes about ten minutes. */
export const RESEARCH_RETEST_MS = 60 * 60_000;
const lastWalkForward = (strategyId: string, instrument: string) =>
  (getDb().query("SELECT MAX(ts) AS t FROM backtests WHERE strategy_id=? AND kind='walkforward' AND instrument=?").get(strategyId, instrument) as { t: number | null }).t ?? 0;
/** The walk-forward history (backtests) keeps every run; the agents' memory gets one note per strategy and coin this often. */
const NOTE_EVERY_MS = 12 * 3_600_000;
const lastNote = new Map<string, number>();
let researchBusy = false;

/** Walk-forward one strategy on one coin; save it, propose (and with auto-apply, apply, unless the strategy is trading:
 *  see selfTunes) better parameters when the evidence bar is met and the strategy is out of its parameter cooldown. null
 *  when the coin has too little history. */
async function researchPair(s: StrategyRow, a: string, auto: boolean) {
  const def = strategyById.get(s.id)!;
  const inst = primaryId(a);
  const days = RESEARCH_DAYS[def.tf] ?? 14;
  const hist = await historyForResearch(inst, def.tf, days);
  if (hist.length < 1500) return null;
  const wf = await runResearch({ kind: 'walkforward', bars: hist, strategyId: s.id, folds: 4 });
  const btId = saveBacktest(s.id, 'walk-forward grid', inst, def.tf, hist, 'walkforward', wf);
  const oos = wf.oos;
  let proposal: string | null = null, applied = false;
  const lastParams = wf.folds.at(-1)?.params;
  const changed = lastParams && JSON.stringify(lastParams) !== JSON.stringify(s.params);
  if (changed && s.stage !== 'retired' && oos.trades >= 20 && oos.expectancy > 0 && oos.profitFactor > 1.1 && oos.bootstrap?.p05 > -0.05 && !paramCooldownActive(s.id)) {
    proposal = createProposal('A08-research', s.id, 'params_update', lastParams, { backtestId: btId, asset: a, oos, combosTried: wf.combosTried, note: 'Past performance does not guarantee future results.' });
    applied = autoDecide(proposal, s.id, auto, 'A08-research', 'walk-forward evidence bar met');
  }
  const key = `${s.id}|${a}`;
  if (now() - (lastNote.get(key) ?? 0) >= NOTE_EVERY_MS) {
    lastNote.set(key, now());
    remember({ kind: 'computed', source: 'walk-forward', asset: a, agent: 'A08-research', content: `${s.id} on ${a} ${def.tf}/${days}d walk-forward: ${oos.trades} OOS trades, expectancy ${oos.expectancy?.toFixed(2)}, PF ${oos.profitFactor?.toFixed(2)}`, evidence: { backtestId: btId } });
  }
  return { line: `${s.id}/${a} OOS ${oos.trades} trades PF ${Number.isFinite(oos.profitFactor) ? Number(oos.profitFactor).toFixed(2) : '—'}`, btId, proposal, applied };
}

/** Research engine v3: every coin the quant agent trades, strategy by strategy (one strategy across all coins, then the
 *  next), so each strategy's pooled cross-coin result fills in quickly, in batches of RESEARCH_BATCH_MS per cycle. Every
 *  cycle also checks whether a research or retired strategy has earned promotion (shadow + walk-forward evidence, see
 *  PROMOTION_RULES). With auto-apply on, promotions, and new parameters for
 *  strategies that aren't trading, are applied immediately once they clear the evidence bar (at most one
 *  parameter change per strategy per PARAM_COOLDOWN_MS); otherwise they wait on BOT for approval. Walk-forwards run
 *  under a CPU budget (RESEARCH_DUTY), so a slow machine researches less often, not the bot less. */
export const A08 = register({
  id: 'A08-research', name: 'Research & Backtest', role: 'Walk-forward validation on every traded coin in a sandboxed worker; proposes parameter changes and promotions, applies them only with auto-apply on; labels outcomes',
  kind: 'deterministic', tools: ['history', 'walk_forward', 'propose_params', 'promote_strategy', 'label_outcomes'], dataSources: ['Coinbase history: 5m 14d, 15m 30d, 1h 120d', 'shadow trades'],
  intervalMs: 5 * 60_000, timeoutMs: 4 * 60_000, canTrade: false,
  async run() {
    const labelled = await A08label();
    const all = listStrategies();
    // long-history evidence (a year of bars per coin) feeds the promotion and retirement rules; refreshed off-process
    const deepJob = maybeRefreshDeep(all.filter((s) => strategyById.has(s.id)));
    const auto = getSetting<boolean>('review_auto_apply', false);
    // promotions first: cheap (database only) and the reason this engine exists
    const promoted: string[] = [];
    for (const p of promotionStatus(all).filter((x) => x.ready)) {
      if (!auto) continue;
      setStrategyStage(p.id, 'paper', 'A08-research (promotion, auto-apply on)');
      promoted.push(p.id);
      remember({ kind: 'decision', source: 'shadow-promotion', agent: 'A08-research', content: `Promoted ${p.id} from ${p.stage} to paper (${p.path} track): ${p.why}`, evidence: p });
      hub.pushIntel({ type: 'signal', severity: 'notice', title: `${p.id} promoted to paper trading`, body: p.why, assets: [], source: 'A08 research (promotion rule)', kind: 'computed' });
      log('info', 'research', `${p.id} promoted (${p.path}): ${p.why}`);
    }
    // retirements regardless of auto-apply: they only stop losses (DEMOTION_RULES), and the strategy keeps being
    // shadow-tracked, so it can earn its way back through the promotion rules
    const retired: string[] = [];
    for (const d of demotionStatus(listStrategies()).filter((x) => x.demote)) {
      const deepSays = d.deep?.verdict === 'negative';
      setStrategyStage(d.id, 'retired', `A08-research (${deepSays ? 'a year of history loses' : 'shadow record loses'})`);
      retired.push(d.id);
      hub.pushIntel({ type: 'risk', severity: 'warn', title: `${d.id} retired: ${deepSays ? 'it lost money over a year of history' : 'its shadow trades lose money'}`, body: d.reason, assets: [], source: 'A08 research (demotion rule)', kind: 'computed' });
      remember({ kind: 'decision', source: 'shadow-demotion', agent: 'A08-research', content: `Retired ${d.id}: ${d.reason}`, evidence: d });
      log('warn', 'research', `${d.id} retired: ${d.reason}`);
    }
    const head = `labelled ${labelled}${promoted.length ? `; PROMOTED ${promoted.join(', ')}` : ''}${retired.length ? `; RETIRED ${retired.join(', ')}` : ''}; long-history ${deepJob}`;
    // a batch that outlived the agent timeout is still running; never run two at once
    if (researchBusy) return { summary: `${head}; previous walk-forward batch still running`, outputs: { promoted, retired } };
    const assets = A03.cfg.assets;
    const strategies = all.filter((s) => strategyById.has(s.id));
    const pairs = strategies.flatMap((s) => assets.map((a) => ({ a, s })));
    if (!pairs.length) return { summary: `${head}; no strategies` };
    researchBusy = true;
    const t0 = now(), lines: string[] = [], backtestIds: string[] = [], proposals: string[] = [];
    let applied = 0, skipped = 0, fresh = 0, failed: string | null = null, cursor = 0;
    try {
      while (lines.length + skipped + fresh < pairs.length) {
        // the rotation position is saved, so restarts continue the sweep instead of re-testing the first pair
        cursor = getSetting<number>('research_cursor', researchCursor);
        const { a, s } = pairs[cursor % pairs.length];
        if (now() - lastWalkForward(s.id, primaryId(a)) < RESEARCH_RETEST_MS) { fresh++; setSetting('research_cursor', researchCursor = cursor + 1); continue; }
        const wait = Math.max(0, researchRestUntil() - now());
        if (now() + wait - t0 > RESEARCH_BATCH_MS) break; // this pair goes first next cycle
        if (wait > 0) await Bun.sleep(wait);
        setSetting('research_cursor', researchCursor = cursor + 1);
        let r: Awaited<ReturnType<typeof researchPair>>;
        try { r = await researchPair(s, a, auto); } catch (e) { failed = `${s.id}/${a}: ${(e as Error).message}`; break; }
        if (!r) { skipped++; continue; }
        lines.push(r.line); backtestIds.push(r.btId);
        if (r.proposal) proposals.push(r.proposal);
        if (r.applied) applied++;
      }
    } finally { researchBusy = false; }
    if (failed && !lines.length) throw new Error(`walk-forward failed: ${failed}`);
    const last = pairs[cursor % pairs.length].s.id;
    const pooled = pooledResearch(last);
    if (!lines.length && !failed && fresh + skipped >= pairs.length) return { summary: `${head}; all ${pairs.length} strategy x coin pairs walk-forwarded within the last hour`, outputs: { promoted, retired } };
    return {
      summary: `${head}; ${lines.length} walk-forwards in ${Math.round((now() - t0) / 1000)}s (sweep ${(cursor % pairs.length) + 1}/${pairs.length})`
        + `${fresh ? `, ${fresh} already tested this hour` : ''}${skipped ? `, ${skipped} skipped (short history)` : ''}${failed ? `; stopped: ${failed}` : ''}`
        + `${proposals.length ? `; ${proposals.length} param proposal(s), ${applied ? `${applied} APPLIED (auto-apply on)` : ''}${applied && applied < proposals.length ? ', ' : ''}${applied < proposals.length ? `${proposals.length - applied} pending approval` : ''}` : ''}`
        + `${lines.length ? `; last ${lines.at(-1)}; ${last} all coins so far: ${pooled.trades} trades over ${pooled.assets} coins, PF ${pooled.profitFactor?.toFixed(2) ?? '—'}` : ''}`,
      outputs: { backtestIds, proposals, applied, promoted, retired },
    };
  },
});

export const A09 = register({
  id: 'A09-orchestrator', name: 'Orchestrator', role: 'Ranks strategy candidates with a transparent versioned score; routes qualifying candidates to risk + execution',
  kind: 'hybrid', tools: ['score_candidate', 'route_to_execution', 'write_brief'], dataSources: ['agent outputs', 'news', 'features', 'regimes'],
  intervalMs: 5 * 60_000, timeoutMs: 30_000, canTrade: false,
  async run() {
    const { A09brief } = await import('./intel-agents');
    const text = await A09brief();
    return { summary: `brief updated (${shared.brief?.source}): ${text.slice(0, 120)}` };
  },
});

/** One closed bar → evaluate every paper-approved strategy for that timeframe → score → route. */
/** At boot, a bar that closed less than this long ago and was not evaluated yet is evaluated (signals still fresh). */
export const BOOT_CATCHUP_MS = 120_000;
const lastEvaluated = new Map<string, number>(); // `${asset}|${tf}` -> bar time already evaluated (also saved, see below)
/** Heartbeat for the UI: when strategies last checked a closed bar, and how many bars since boot. */
export const evalStats = { lastAt: 0, bars: 0, lastAsset: '' };

async function onBarClose(asset: string, tf: string) {
  const barT = bars(asset, tf as any).at(-1)?.t;
  // Each closed bar is evaluated once, across restarts too: the last evaluated bar is saved, so a fresh process can
  // pick up a bar that closed while it was booting without ever evaluating a bar twice.
  const k = `${asset}|${tf}`;
  if (barT === undefined || barT <= (lastEvaluated.get(k) ?? getSetting<number>(`eval_bar:${k}`, 0))) return;
  lastEvaluated.set(k, barT);
  setSetting(`eval_bar:${k}`, barT);
  if (!A03.cfg.assets.includes(asset)) return;
  // Every strategy on this timeframe is evaluated: paper-approved ones may trade; research and retired ones are
  // followed as shadow trades only, so they keep collecting forward evidence without risking money.
  const all = listStrategies().filter((s) => s.tf === tf && strategyById.has(s.id));
  if (!all.length) return;
  const isLive = (s: (typeof all)[number]) => paperApproved(s) && (A03.cfg.permittedStrategies?.includes(s.id) ?? true);
  const nLive = all.filter(isLive).length;
  evalStats.lastAt = now(); evalStats.bars++; evalStats.lastAsset = asset;
  const signals: { s: (typeof all)[number]; sig: StrategySignal; shadowId: string | null }[] = [];
  let shadows = 0;
  await A03.job(`evaluate ${asset} ${tf} close`, async () => {
    const window = bars(asset, tf as any).slice(-WINDOW);
    for (const s of all) {
      const def = strategyById.get(s.id)!;
      const sig = def.evaluate(window, { ...def.defaults, ...s.params });
      if (!sig) continue;
      const live = isLive(s);
      const shadowId = openShadow({ strategy: `${s.id}@${s.version}`, strategyId: s.id, stage: live ? 'paper' : s.stage === 'paper' ? 'not_permitted' : s.stage, instrument: primaryId(asset), asset, tf, sig });
      if (shadowId) shadows++;
      if (!live) continue;
      signals.push({ s, sig, shadowId });
      getDb().query('INSERT INTO signals (id, ts, agent, strategy, instrument, direction, score, horizon, evidence, invalidation, expires_at, status, detail) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run(uid('s'), now(), 'A03-quant', `${s.id}@${s.version}`, primaryId(asset), sig.direction, null, `${sig.maxBars}x${tf}`, j(sig.evidence), `stop ${sig.stop}`, now() + paper.policy.signalTtlMs, 'raw', sig.rationale);
    }
    return { summary: `${asset}: ${nLive} live + ${all.length - nLive} shadow-only strategies evaluated on ${window.length} closed ${tf} bars; ${signals.length} signal(s); ${shadows} new shadow trade(s)`, signals: signals.length };
  });
  for (const { s, sig, shadowId } of signals) {
    const r = await A09.job(`score ${s.id} ${asset}`, () => route(asset, tf, s, sig));
    markShadow(shadowId, r?.candId ?? null);
  }
}

export async function route(asset: string, tf: string, s: ReturnType<typeof listStrategies>[number], sig: StrategySignal) {
  const instrument = primaryId(asset);
  const short = sig.direction === 'short';
  const scored = scoreSignal(asset, s, sig.direction);
  const regime = shared.regimes.get(asset)?.trend;
  const expiresAt = sig.barTime + tfMs(tf as any) + paper.policy.signalTtlMs;
  const breadth = marketBreadth(now(), ASSET_IDS, bars);
  const gate = gateEntry(sig.direction, breadth);
  const market = { above50: breadth.above50, coins: breadth.n, open: breadth.open, barT: breadth.barT, ...(breadth.asOf != null ? { asOf: breadth.asOf } : {}) };
  const base = { instrument, strategy: `${s.id}@${s.version}`, direction: sig.direction, score: scored.score, evidence: { signal: sig, scoring: SCORING_VERSION, market }, expiresAt, regime };
  // The market breadth gate goes first, so every signal it holds back is tagged with it: the shadow record and the
  // auto-retire rule keep those apart from the trades the strategy really takes (shadow.ts).
  if (!gate.ok) {
    const cid = recordCandidate({ ...base, status: 'rejected', reasons: { reject: gate.reason, parts: scored.parts, ...(scored.reject ? { scoreReject: scored.reject } : {}) } });
    return { summary: `${asset} ${s.id} held back: ${gate.reason}`, candId: cid };
  }
  if (scored.reject || scored.score < SCORE_THRESHOLD) {
    const reason = scored.reject ?? `score ${scored.score} < ${SCORE_THRESHOLD}`;
    const cid = recordCandidate({ ...base, status: 'rejected', reasons: { reject: reason, parts: scored.parts } });
    return { summary: `${asset} ${s.id} rejected: ${reason}`, candId: cid };
  }
  const book = hub.books.get(instrument);
  // Limit style joins the near side (post-only, maker fee, fill not guaranteed): the best bid for a long, the best
  // ask for a short. Market style crosses: pays the ask for a long, sells into the bid for a short.
  const limit = PAPER_CONFIG.orderStyle === 'limit';
  const top = limit === !short ? book?.bids[0] : book?.asks[0];
  // On time (within signalTtlMs of the close) routes as always. A bar that reached us late (feed or internet
  // outage) still routes within a short grace window if the price is still close to the signal's: see late-signal.ts.
  const t = now();
  const timing = signalTiming({
    now: t, barTime: sig.barTime, barMs: tfMs(tf as any), ttlMs: paper.policy.signalTtlMs, sigRef: sig.ref, stop: sig.stop,
    price: book?.valid && top ? top.p : null, priceAgeMs: book ? t - book.ts : null, maxQuoteAgeMs: paper.policy.maxQuoteAgeMs,
  });
  if (!timing.ok) {
    const cid = recordCandidate({ ...base, status: 'expired', reasons: { reject: timing.reason, parts: scored.parts } });
    return { summary: `${asset} ${s.id} expired before routing: ${timing.reason}`, candId: cid };
  }
  const parts: typeof scored.parts = timing.late ? [...scored.parts, { rule: timing.detail, delta: 0 }] : scored.parts;
  if (timing.late) log('info', 'A09', `${asset} ${s.id}: ${timing.detail}`);
  if (limit && !(book?.valid && top)) {
    const cid = recordCandidate({ ...base, status: 'rejected', reasons: { reject: 'no valid book to price a limit order', parts } });
    return { summary: `${asset} ${s.id} rejected: no valid book`, candId: cid };
  }
  const ref = book?.valid && top ? top.p : sig.ref;
  if (short ? ref <= sig.target || ref >= sig.stop : ref >= sig.target || ref <= sig.stop) {
    const cid = recordCandidate({ ...base, status: 'rejected', reasons: { reject: `price ${ref} already outside stop/target`, parts } });
    return { summary: `${asset} ${s.id} rejected: price moved past levels`, candId: cid };
  }
  // The public demo stops here: the signal passed everything above and is shown, but no order follows, not even on paper.
  if (isDemo()) {
    const cid = recordCandidate({ ...base, status: 'rejected', reasons: { reject: 'signals_only: the demo places no trades', parts } });
    return { summary: `${asset} ${s.id} score ${scored.score}: signal only, the demo places no trades`, candId: cid };
  }
  const candId = recordCandidate({ ...base, status: 'routed', reasons: { parts } });
  const clientOrderId = 'ax-' + sha(`${s.id}|${instrument}|${sig.barTime}`).slice(0, 20);
  const res = await A07.job(`paper entry ${asset} ${s.id}`, async () => {
    const r = await paper.submitEntry({
      intent: { clientOrderId, instrumentId: instrument, asset, side: short ? 'sell' : 'buy', purpose: 'entry', refPrice: ref, stop: sig.stop, target: sig.target, strategyId: `${s.id}@${s.version}`, createdAt: now(), mode: 'paper',
        ...(limit ? { orderType: 'limit' as const, limitPrice: ref } : { orderType: 'market' as const }) },
      agent: 'A07-execution', confidence: scored.score / 100, rationale: sig.rationale, evidence: { parts, signal: sig.evidence },
      invalidation: `price ${short ? '>=' : '<='} ${sig.stop.toPrecision(6)}`, timeStopAt: now() + sig.maxBars * tfMs(tf as any), strategyApproved: true,
      correlations: shared.correlations[asset] ?? {}, candidateId: candId,
    });
    getDb().query('UPDATE candidates SET status=?, order_id=? WHERE id=?').run(r.decision.approved ? 'ordered' : 'risk_rejected', r.orderId || null, candId);
    const failed = r.decision.checks.filter((c) => !c.pass).map((c) => c.name);
    return { summary: r.decision.approved ? `${short ? 'SHORT ' : ''}order ${r.orderId} qty ${r.decision.qty.toPrecision(4)}` : `risk rejected: ${failed.join(', ')}` };
  });
  return { summary: `${asset} ${s.id} score ${scored.score} → ${res?.summary ?? 'execution agent paused'}`, candId };
}

/** Wire event-driven behaviour. Called once at boot. */
export function startTradingAgents() {
  barBus.on('close', ({ asset, tf }) => {
    if (tf !== '5m' && tf !== '15m' && tf !== '1h') return;
    try { advanceShadows(asset, tf, bars(asset, tf)); } catch (e) { log('error', 'shadow', (e as Error).message); }
    void onBarClose(asset, tf).catch((e) => log('error', 'A09', (e as Error).message));
  });
  // shadows that closed before futures scoring existed get their futures result once
  try { const n = backfillFuturesScores(); if (n) log('info', 'shadow', `futures scores backfilled for ${n} closed shadow trades`); } catch (e) { log('error', 'shadow', (e as Error).message); }
  // shadows that were open when AXON stopped catch up on the bars it has now
  for (const a of A03.cfg.assets) for (const tf of ['5m', '15m', '1h'] as const) {
    try { advanceShadows(a, tf, bars(a, tf)); } catch (e) { log('error', 'shadow', (e as Error).message); }
  }
  // A restart can land just after a bar closed; that bar arrives already in the seeded store, so no close event fires.
  // Evaluate it now if it is still fresh enough to act on (onBarClose skips bars an earlier process evaluated). Past
  // the usual window, route() applies the late-signal rule: only if the price is still close to the signal's.
  for (const a of A03.cfg.assets) for (const tf of ['5m', '15m', '1h'] as const) {
    if ((lastBarAge(a, tf) ?? Infinity) < Math.max(BOOT_CATCHUP_MS, lateGraceMs(tfMs(tf)))) void onBarClose(a, tf).catch((e) => log('error', 'A09', (e as Error).message));
  }
  paperBus.on('risk', ({ decision, intent }) => {
    void A06.job(`gate ${intent.clientOrderId}`, async () => ({
      summary: `${intent.instrumentId} ${decision.approved ? 'APPROVED' : 'REJECTED'} (${decision.checks.filter((c) => c.pass).length}/${decision.checks.length} checks)${decision.approved ? '' : ': ' + decision.checks.filter((c) => !c.pass).map((c) => c.name).join(', ')}`,
      outputs: { checks: decision.checks },
    }));
  });
  let lastMonitor = 0;
  hub.bus.on('book', () => { if (now() - lastMonitor > 250 && paper.hasActivity()) { lastMonitor = now(); paper.monitor(); } });
  hub.bus.on('trade', (t) => paper.onTrade(t)); // resting limit orders fill only from real prints
  paperBus.on('position', (p) => {
    if (p.status === 'closed') remember({ kind: 'decision', source: 'paper-engine', asset: p.asset, agent: 'A07-execution', content: `Closed ${p.strategy} ${p.asset} (${p.exit_reason})`, evidence: { positionId: p.id } });
  });
  void agentBus;
}
