// Event-driven bar backtester + walk-forward validation. Rules that prevent optimistic results:
//  - signals use only bars [0..i] (strategy receives a trailing window ending at the decision bar)
//  - market style: entry fills at the NEXT bar open plus slippage; never at the signal bar's close
//  - limit style (mirrors the paper engine's post-only entry at the best bid): a buy limit rests at the signal
//    bar's close and fills only if a later bar trades strictly BELOW it (a touch is not a fill; queue position is
//    unknown in bar data, so only a trade-through counts). Unfilled after limitTtlBars bars, it is a missed entry.
//    On the fill bar the stop is checked but the target is not (the high may have come before the fill).
//    The take-profit is a resting maker sell: it fills only if a bar trades strictly above it, at the target price.
//  - if stop and target are both inside one bar, the stop is assumed to fill first
//  - gaps through the stop fill at the bar open (worse price); stops and time stops pay taker fee + slippage
//  - position size uses the same risk rule as the live paper engine
//  - shorts are the mirror image: a sell limit rests at the close and fills only if a later bar trades strictly ABOVE
//    it; stops are above, targets below; the modelled borrow fee (exec-config.ts) is charged at exit
// Historical results are research evidence only, never a guarantee of future performance.
import type { Candle } from '../../shared/types';
import { tradeStats, maxDrawdown, sharpe, sortino, bootstrapFinalReturn, simpleReturns } from '../../shared/stats';
import { IndCtx, type StrategyDef, type StrategySignal } from './strategies';
import { EXEC, borrowFee, SLIPPAGE_BPS, TIME_EXIT } from './exec-config';
import { afterTimeStop, CLOSE_AT_TIME, type TimeExit } from '../../shared/timeexit';
export type { TimeExit };

export const WINDOW = 300; // identical trailing window used live (orchestrator) and in research

export interface BtConfig {
  feeRate: number; slippageBps: number; riskPct: number; maxPositionPct: number; startEquity: number;
  orderStyle?: 'market' | 'limit'; makerFeeRate?: number; limitTtlBars?: number;
  /** What happens once a trade has been open maxBars bars (shared/timeexit.ts). Absent: close at market. */
  timeExit?: TimeExit;
}
// limitTtlBars 1: the live entry lives 120 s, shorter than one 5m bar, so it gets at most the next bar.
export const DEFAULT_BT: BtConfig = { feeRate: EXEC.takerFee, slippageBps: SLIPPAGE_BPS, riskPct: 0.005, maxPositionPct: 0.15, startEquity: 100_000,
  orderStyle: EXEC.orderStyle, makerFeeRate: EXEC.makerFee, limitTtlBars: 1, timeExit: TIME_EXIT };

/** risk: dollars lost had the initial stop filled exactly (qty × entry-to-stop), so pnl / risk is the trade's R. */
export interface BtTrade { entryT: number; exitT: number; entry: number; exit: number; qty: number; pnl: number; ret: number; reason: string; fees: number; side?: 'long' | 'short'; risk?: number }
export interface BtResult {
  trades: BtTrade[];
  missed: { t: number; limit: number }[];
  equity: { t: number; e: number }[];
  metrics: Record<string, number>;
  baseline: { buyHold: number; noTrade: number };
  bars: number; from: number; to: number;
  config: { orderStyle: 'market' | 'limit'; takerFee: number; makerFee: number; slippageBps: number };
}

/** Signals already computed for one parameter set, indexed by bar. A signal at bar i is a pure function of the trailing
 *  window ending at i and the parameters, so it can be reused across folds and runs on the same bars. */
export type SignalCache = (StrategySignal | null | undefined)[];

export function backtest(bars: Candle[], s: StrategyDef, params: Record<string, number>, cfg: BtConfig = DEFAULT_BT, startIdx = 0, endIdx = bars.length, sigs?: SignalCache): BtResult {
  const trades: BtTrade[] = [];
  const missed: { t: number; limit: number }[] = [];
  const equity: { t: number; e: number }[] = [];
  const limitStyle = cfg.orderStyle === 'limit';
  const makerFee = cfg.makerFeeRate ?? cfg.feeRate;
  const ttl = Math.max(1, cfg.limitTtlBars ?? 1);
  let cash = cfg.startEquity;
  type Pos = { qty: number; entry: number; stop: number; target: number; entryIdx: number; maxBars: number; fees: number; entryT: number; short: boolean; locked?: boolean; risk: number };
  const te: TimeExit = cfg.timeExit ?? CLOSE_AT_TIME;
  const pad = te.pad ?? makerFee + cfg.feeRate + (2 * cfg.slippageBps) / 1e4; // maker in, taker out, slippage both ways
  /** Checked at the close of each bar once the hold time is up: true to exit now; otherwise the stop may ratchet. */
  const timeUp = (p: Pos, i: number, close: number): boolean => {
    const v = afterTimeStop(te, { short: p.short, entry: p.entry, stop: p.stop, price: close, held: i - p.entryIdx, maxHold: p.maxBars, pad });
    if (v.close) return true;
    if (v.stop !== p.stop) { p.stop = v.stop; p.locked = true; }
    return false;
  };
  let pos = null as Pos | null; // assigned inside open(), so keep TS from narrowing it to null
  let pending: (NonNullable<ReturnType<StrategyDef['evaluate']>> & { limit: number; expiresIdx: number }) | null = null;
  const slip = cfg.slippageBps / 1e4;
  const from = Math.max(startIdx, s.minBars);
  const open = (fill: number, feeRate: number, i: number, p: NonNullable<typeof pending>) => {
    const short = p.direction === 'short';
    const stopDist = short ? p.stop - fill : fill - p.stop;
    if (stopDist <= 0) return;
    const eq = cash;
    const qty = Math.min((eq * cfg.riskPct) / stopDist, (eq * cfg.maxPositionPct) / fill);
    const fee = qty * fill * feeRate;
    cash += short ? qty * fill - fee : -(qty * fill + fee);
    pos = { qty, entry: fill, stop: p.stop, target: p.target, entryIdx: i, maxBars: p.maxBars, fees: fee, entryT: bars[i].t, short, risk: qty * stopDist };
  };
  /** Book an exit; returns the trade. Shorts buy back (and pay the modelled borrow fee). */
  const close = (p: Pos, exit: number, fee: number, t: number, reason: string): BtTrade => {
    const borrow = p.short ? borrowFee(p.entry * p.qty, t - p.entryT) : 0;
    cash += p.short ? -(p.qty * exit + fee + borrow) : p.qty * exit - fee;
    const pnl = (p.short ? p.entry - exit : exit - p.entry) * p.qty - fee - p.fees - borrow;
    return { entryT: p.entryT, exitT: t, entry: p.entry, exit, qty: p.qty, pnl, ret: pnl / (p.entry * p.qty), reason, fees: fee + p.fees + borrow, side: p.short ? 'short' : 'long', risk: p.risk };
  };
  for (let i = from; i < endIdx; i++) {
    const b = bars[i];
    let filledThisBar = false;
    // 1) execute a pending entry in this bar
    if (pending && !pos) {
      const sh = pending.direction === 'short';
      if (!limitStyle) { open(b.o * (sh ? 1 - slip : 1 + slip), cfg.feeRate, i, pending); pending = null; }
      else if (sh ? b.h > pending.limit : b.l < pending.limit) { open(pending.limit, makerFee, i, pending); filledThisBar = true; pending = null; }
      else if (i >= pending.expiresIdx) { missed.push({ t: b.t, limit: pending.limit }); pending = null; }
    }
    // 2) manage open position within this bar (conservative ordering)
    if (pos) {
      const p: Pos = pos;
      let exit: number | null = null, reason = '', exitFee = cfg.feeRate;
      // adverse = toward the stop: down for a long, up for a short. Market exits pay slippage in the adverse direction.
      const adv = (x: number) => (p.short ? x * (1 + slip) : x * (1 - slip));
      const hitStopOpen = p.short ? b.o >= p.stop : b.o <= p.stop;
      const hitStop = p.short ? b.h >= p.stop : b.l <= p.stop;
      if (hitStopOpen) { exit = adv(b.o); reason = p.locked ? 'profit_lock' : 'stop_gap'; }
      else if (hitStop) { exit = adv(p.stop); reason = p.locked ? 'profit_lock' : 'stop'; }
      else if (limitStyle) {
        if (!filledThisBar && (p.short ? b.l < p.target : b.h > p.target)) { exit = p.target; reason = 'target'; exitFee = makerFee; }
        else if (timeUp(p, i, b.c)) { exit = adv(b.c); reason = 'time_stop'; }
      }
      else if (p.short ? b.l <= p.target : b.h >= p.target) { exit = adv(p.target); reason = 'target'; }
      else if (timeUp(p, i, b.c)) { exit = adv(b.c); reason = 'time_stop'; }
      if (exit !== null) {
        trades.push(close(p, exit, p.qty * exit * exitFee, b.t, reason));
        pos = null;
      }
    }
    // 3) evaluate the strategy on CLOSED bars up to and including i; act from the next bar
    if (!pos && !pending) {
      let sig = sigs?.[i];
      if (sig === undefined) {
        sig = s.evaluate(bars.slice(Math.max(0, i + 1 - WINDOW), i + 1), params);
        if (sigs) sigs[i] = sig;
      }
      pending = sig ? { ...sig, limit: b.c, expiresIdx: i + ttl } : null;
    }
    const mark = pos ? (pos.short ? -1 : 1) * pos.qty * b.c : 0;
    equity.push({ t: b.t, e: cash + mark });
  }
  if (pos) { // close at last close for accounting
    const p: Pos = pos;
    const last = bars[endIdx - 1];
    trades.push(close(p, last.c, p.qty * last.c * cfg.feeRate, last.t, 'end_of_data'));
  }
  const eqv = equity.map((x) => x.e);
  const daily: number[] = [];
  for (let k = 0; k < equity.length; ) {
    const day = Math.floor(equity[k].t / 86_400_000);
    let lastE = equity[k].e;
    while (k < equity.length && Math.floor(equity[k].t / 86_400_000) === day) { lastE = equity[k].e; k++; }
    daily.push(lastE);
  }
  const dr = simpleReturns([cfg.startEquity, ...daily]);
  const st = tradeStats(trades.map((t) => t.pnl));
  const span = endIdx - from;
  const first = bars[from], lastBar = bars[endIdx - 1];
  const exposureBars = trades.reduce((a, t) => a + (t.exitT - t.entryT), 0);
  return {
    trades, missed, equity,
    metrics: {
      netReturn: (eqv.at(-1) ?? cfg.startEquity) / cfg.startEquity - 1,
      maxDrawdown: maxDrawdown(eqv).mdd,
      sharpe: sharpe(dr, 365), sortino: sortino(dr, 365),
      trades: st.trades, winRate: st.winRate, profitFactor: st.profitFactor, expectancy: st.expectancy,
      avgWin: st.avgWin, avgLoss: st.avgLoss, fees: trades.reduce((a, t) => a + t.fees, 0),
      exposure: lastBar && first ? exposureBars / (lastBar.t - first.t || 1) : 0,
      turnover: trades.reduce((a, t) => a + t.entry * t.qty * 2, 0) / cfg.startEquity,
      missedEntries: missed.length,
      fillRate: trades.length + missed.length ? trades.length / (trades.length + missed.length) : NaN,
    },
    baseline: { buyHold: first && lastBar ? lastBar.c / first.o - 1 : NaN, noTrade: 0 },
    bars: span, from: first?.t ?? 0, to: lastBar?.t ?? 0,
    config: { orderStyle: limitStyle ? 'limit' : 'market', takerFee: cfg.feeRate, makerFee: limitStyle ? makerFee : cfg.feeRate, slippageBps: cfg.slippageBps },
  };
}

export function* grid(g: Record<string, number[]>, base: Record<string, number>): Generator<Record<string, number>> {
  const keys = Object.keys(g);
  const rec = function* (i: number, acc: Record<string, number>): Generator<Record<string, number>> {
    if (i === keys.length) { yield { ...acc }; return; }
    for (const v of g[keys[i]]) yield* rec(i + 1, { ...acc, [keys[i]]: v });
  };
  yield* rec(0, { ...base });
}

/**
 * Anchored walk-forward: for each fold, choose parameters on all data BEFORE the fold (in-sample), then
 * evaluate them on the fold (out-of-sample). Reports both and the number of parameter sets tried
 * (multiple-comparison context).
 */
export function walkForward(bars: Candle[], s: StrategyDef, folds = 4, cfg: BtConfig = DEFAULT_BT) {
  const n = bars.length;
  const testLen = Math.floor(n / (folds + 1));
  const results: any[] = [];
  const combos = [...grid(s.grid, s.defaults)];
  // Every in-sample run of every combo evaluates the same bars [minBars, last trainEnd), and a signal is a pure function
  // of (window, params). So signals are computed once per (bar, combo) up front, with one shared indicator context per
  // bar (RSI, ATR, EMAs, bands are computed once per bar, not once per combo per fold). Later bars (the last fold's
  // out-of-sample stretch, best combo only) are evaluated on demand and cached the same way.
  const cache = new Map<Record<string, number>, SignalCache>(combos.map((p) => [p, new Array(n)]));
  const sigTables = combos.map((p) => cache.get(p)!);
  for (let i = s.minBars, end = testLen * folds; i < end; i++) {
    const window = bars.slice(Math.max(0, i + 1 - WINDOW), i + 1);
    const ctx = new IndCtx(window);
    for (let c = 0; c < combos.length; c++) sigTables[c][i] = s.evaluate(window, combos[c], ctx);
  }
  const oosTrades: BtTrade[] = [];
  let oosMissed = 0;
  for (let f = 0; f < folds; f++) {
    const trainEnd = testLen * (f + 1);
    const testEnd = f === folds - 1 ? n : trainEnd + testLen;
    let best: { params: Record<string, number>; score: number; is: BtResult } | null = null;
    for (const p of combos) {
      const r = backtest(bars, s, p, cfg, 0, trainEnd, cache.get(p));
      const score = r.metrics.trades >= 8 ? r.metrics.expectancy : -Infinity;
      if (!best || score > best.score) best = { params: p, score, is: r };
    }
    const oos = backtest(bars, s, best!.params, cfg, Math.max(0, trainEnd - WINDOW), testEnd, cache.get(best!.params));
    const oosOnly = oos.trades.filter((t) => t.entryT >= bars[trainEnd].t);
    oosTrades.push(...oosOnly);
    oosMissed += oos.missed.filter((m) => m.t >= bars[trainEnd].t).length;
    results.push({
      fold: f + 1, trainTo: bars[trainEnd - 1].t, testFrom: bars[trainEnd].t, testTo: bars[testEnd - 1].t,
      params: best!.params, inSample: best!.is.metrics, outOfSample: oos.metrics, oosBuyHold: oos.baseline.buyHold,
    });
  }
  const st = tradeStats(oosTrades.map((t) => t.pnl));
  return {
    folds: results, combosTried: combos.length, config: backtest(bars.slice(0, 1), s, s.defaults, cfg).config,
    oos: { ...st, missedEntries: oosMissed, fillRate: st.trades + oosMissed ? st.trades / (st.trades + oosMissed) : NaN, bootstrap: bootstrapFinalReturn(oosTrades.map((t) => t.ret * cfg.maxPositionPct), 1000, 7) },
    note: 'Out-of-sample aggregates only use trades entered after each fold\'s training cutoff. Parameter selection maximized in-sample expectancy with >=8 trades.',
  };
}
