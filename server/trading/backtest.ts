// Event-driven bar backtester + walk-forward validation. Rules that prevent optimistic results:
//  - signals use only bars [0..i] (strategy receives a trailing window ending at the decision bar)
//  - entry fills at the NEXT bar open plus slippage; never at the signal bar's close
//  - if stop and target are both inside one bar, the stop is assumed to fill first
//  - gaps through the stop fill at the bar open (worse price)
//  - taker fees on both legs; position size uses the same risk rule as the live paper engine
// Historical results are research evidence only, never a guarantee of future performance.
import type { Candle } from '../../shared/types';
import { tradeStats, maxDrawdown, sharpe, sortino, bootstrapFinalReturn, simpleReturns } from '../../shared/stats';
import type { StrategyDef } from './strategies';

export const WINDOW = 300; // identical trailing window used live (orchestrator) and in research

export interface BtConfig { feeRate: number; slippageBps: number; riskPct: number; maxPositionPct: number; startEquity: number }
export const DEFAULT_BT: BtConfig = { feeRate: 0.0025, slippageBps: 3, riskPct: 0.005, maxPositionPct: 0.15, startEquity: 100_000 };

export interface BtTrade { entryT: number; exitT: number; entry: number; exit: number; qty: number; pnl: number; ret: number; reason: string; fees: number }
export interface BtResult {
  trades: BtTrade[];
  equity: { t: number; e: number }[];
  metrics: Record<string, number>;
  baseline: { buyHold: number; noTrade: number };
  bars: number; from: number; to: number;
}

export function backtest(bars: Candle[], s: StrategyDef, params: Record<string, number>, cfg: BtConfig = DEFAULT_BT, startIdx = 0, endIdx = bars.length): BtResult {
  const trades: BtTrade[] = [];
  const equity: { t: number; e: number }[] = [];
  let cash = cfg.startEquity;
  let pos: { qty: number; entry: number; stop: number; target: number; entryIdx: number; maxBars: number; fees: number; entryT: number } | null = null;
  let pending: ReturnType<StrategyDef['evaluate']> = null;
  const slip = cfg.slippageBps / 1e4;
  const from = Math.max(startIdx, s.minBars);
  for (let i = from; i < endIdx; i++) {
    const b = bars[i];
    // 1) execute a pending entry at this bar's open
    if (pending && !pos) {
      const fill = b.o * (1 + slip);
      const stopDist = fill - pending.stop;
      if (stopDist > 0) {
        const eq = cash;
        const qty = Math.min((eq * cfg.riskPct) / stopDist, (eq * cfg.maxPositionPct) / fill);
        const fee = qty * fill * cfg.feeRate;
        cash -= qty * fill + fee;
        pos = { qty, entry: fill, stop: pending.stop, target: pending.target, entryIdx: i, maxBars: pending.maxBars, fees: fee, entryT: b.t };
      }
      pending = null;
    }
    // 2) manage open position within this bar (conservative ordering)
    if (pos) {
      let exit: number | null = null, reason = '';
      if (b.o <= pos.stop) { exit = b.o * (1 - slip); reason = 'stop_gap'; }
      else if (b.l <= pos.stop) { exit = pos.stop * (1 - slip); reason = 'stop'; }
      else if (b.h >= pos.target) { exit = pos.target * (1 - slip); reason = 'target'; }
      else if (i - pos.entryIdx >= pos.maxBars) { exit = b.c * (1 - slip); reason = 'time_stop'; }
      if (exit !== null) {
        const fee = pos.qty * exit * cfg.feeRate;
        cash += pos.qty * exit - fee;
        const pnl = (exit - pos.entry) * pos.qty - fee - pos.fees;
        trades.push({ entryT: pos.entryT, exitT: b.t, entry: pos.entry, exit, qty: pos.qty, pnl, ret: pnl / (pos.entry * pos.qty), reason, fees: fee + pos.fees });
        pos = null;
      }
    }
    // 3) evaluate the strategy on CLOSED bars up to and including i; act next bar
    if (!pos && !pending) {
      const window = bars.slice(Math.max(0, i + 1 - WINDOW), i + 1);
      pending = s.evaluate(window, params);
    }
    const mark = pos ? pos.qty * b.c : 0;
    equity.push({ t: b.t, e: cash + mark });
  }
  if (pos) { // close at last close for accounting
    const last = bars[endIdx - 1];
    const fee = pos.qty * last.c * cfg.feeRate;
    cash += pos.qty * last.c - fee;
    const pnl = (last.c - pos.entry) * pos.qty - fee - pos.fees;
    trades.push({ entryT: pos.entryT, exitT: last.t, entry: pos.entry, exit: last.c, qty: pos.qty, pnl, ret: pnl / (pos.entry * pos.qty), reason: 'end_of_data', fees: fee + pos.fees });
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
    trades, equity,
    metrics: {
      netReturn: (eqv.at(-1) ?? cfg.startEquity) / cfg.startEquity - 1,
      maxDrawdown: maxDrawdown(eqv).mdd,
      sharpe: sharpe(dr, 365), sortino: sortino(dr, 365),
      trades: st.trades, winRate: st.winRate, profitFactor: st.profitFactor, expectancy: st.expectancy,
      avgWin: st.avgWin, avgLoss: st.avgLoss, fees: trades.reduce((a, t) => a + t.fees, 0),
      exposure: lastBar && first ? exposureBars / (lastBar.t - first.t || 1) : 0,
      turnover: trades.reduce((a, t) => a + t.entry * t.qty * 2, 0) / cfg.startEquity,
    },
    baseline: { buyHold: first && lastBar ? lastBar.c / first.o - 1 : NaN, noTrade: 0 },
    bars: span, from: first?.t ?? 0, to: lastBar?.t ?? 0,
  };
}

function* grid(g: Record<string, number[]>, base: Record<string, number>): Generator<Record<string, number>> {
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
  const oosTrades: BtTrade[] = [];
  for (let f = 0; f < folds; f++) {
    const trainEnd = testLen * (f + 1);
    const testEnd = f === folds - 1 ? n : trainEnd + testLen;
    let best: { params: Record<string, number>; score: number; is: BtResult } | null = null;
    for (const p of combos) {
      const r = backtest(bars, s, p, cfg, 0, trainEnd);
      const score = r.metrics.trades >= 8 ? r.metrics.expectancy : -Infinity;
      if (!best || score > best.score) best = { params: p, score, is: r };
    }
    const oos = backtest(bars, s, best!.params, cfg, Math.max(0, trainEnd - WINDOW), testEnd);
    const oosOnly = oos.trades.filter((t) => t.entryT >= bars[trainEnd].t);
    oosTrades.push(...oosOnly);
    results.push({
      fold: f + 1, trainTo: bars[trainEnd - 1].t, testFrom: bars[trainEnd].t, testTo: bars[testEnd - 1].t,
      params: best!.params, inSample: best!.is.metrics, outOfSample: oos.metrics, oosBuyHold: oos.baseline.buyHold,
    });
  }
  const st = tradeStats(oosTrades.map((t) => t.pnl));
  return {
    folds: results, combosTried: combos.length,
    oos: { ...st, bootstrap: bootstrapFinalReturn(oosTrades.map((t) => t.ret * cfg.maxPositionPct), 1000, 7) },
    note: 'Out-of-sample aggregates only use trades entered after each fold\'s training cutoff. Parameter selection maximized in-sample expectancy with >=8 trades.',
  };
}
