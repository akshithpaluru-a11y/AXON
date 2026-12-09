// Shadow trade simulation: one strategy signal followed bar by bar exactly the way the backtester trades it.
//   - limit style: rests at the signal close for `ttlBars` bars and fills only on a trade-through (a touch is not a
//     fill), at the limit, maker fee; market style: fills at the next bar's open plus slippage, taker fee;
//   - each bar the stop is checked first (a gap through it exits at the open); the take-profit fills as maker only on a
//     trade-through and never on the fill bar (limit style); after `maxBars` bars the time-exit rule (shared/timeexit.ts)
//     is applied at each close: exit at the close, or keep a winner open with its stop ratcheted (lockStop);
//   - stops and time stops pay taker fee plus slippage in the adverse direction; shorts pay the modelled borrow fee.
// Pure (no I/O), so the live tracker and the tests share it. Returns are net, as a fraction of the entry notional.
import type { Candle } from './types';
import { afterTimeStop, CLOSE_AT_TIME, type TimeExit } from './timeexit';

export interface ShadowCosts { style: 'limit' | 'market'; makerFee: number; takerFee: number; slippageBps: number; borrowPer4h: number; ttlBars: number; timeExit?: TimeExit }

export interface Shadow {
  direction: 'long' | 'short'; ref: number; stop: number; target: number; maxBars: number;
  lockStop?: number | null;    // stop ratcheted by the time-exit rule after maxBars; `stop` stays the initial risk
  status: 'pending' | 'open' | 'closed' | 'missed';
  waited: number;              // bars seen while waiting for the limit fill
  entryT: number | null; entry: number | null; entryFee: number;
  held: number;                // bars since the fill bar
  exitT: number | null; exit: number | null; exitReason: string | null;
  ret: number | null;          // net return on the entry notional
  rMult: number | null;        // net result in units of the initial risk (entry to stop)
}

export const newShadow = (sig: { direction: 'long' | 'short'; ref: number; stop: number; target: number; maxBars: number }): Shadow => ({
  direction: sig.direction, ref: sig.ref, stop: sig.stop, target: sig.target, maxBars: sig.maxBars,
  status: 'pending', waited: 0, entryT: null, entry: null, entryFee: 0, held: 0, exitT: null, exit: null, exitReason: null, ret: null, rMult: null,
});

const BORROW_PERIOD_MS = 4 * 3600_000;

/** Advance a shadow by one closed bar that comes after its signal bar. */
export function stepShadow(s: Shadow, b: Candle, c: ShadowCosts): Shadow {
  if (s.status === 'closed' || s.status === 'missed') return s;
  const short = s.direction === 'short';
  const slip = c.slippageBps / 1e4;
  const x: Shadow = { ...s };
  let filledThisBar = false;
  if (x.status === 'pending') {
    x.waited++;
    if (c.style === 'market') {
      Object.assign(x, { status: 'open', entry: b.o * (short ? 1 - slip : 1 + slip), entryT: b.t, entryFee: c.takerFee, held: 0 });
    } else if (short ? b.h > x.ref : b.l < x.ref) {
      Object.assign(x, { status: 'open', entry: x.ref, entryT: b.t, entryFee: c.makerFee, held: 0 });
      filledThisBar = true;
    } else {
      if (x.waited >= Math.max(1, c.ttlBars)) x.status = 'missed';
      return x;
    }
  } else {
    x.held++;
  }
  const entry = x.entry!;
  const adv = (p: number) => (short ? p * (1 + slip) : p * (1 - slip));
  const locked = x.lockStop != null, stop = x.lockStop ?? x.stop;
  const te = c.timeExit ?? CLOSE_AT_TIME;
  /** At the close once maxBars are up: true to exit; otherwise the time-exit rule may ratchet lockStop. */
  const timeUp = () => {
    const v = afterTimeStop(te, { short, entry, stop, price: b.c, held: x.held, maxHold: x.maxBars,
      pad: te.pad ?? c.makerFee + c.takerFee + (2 * c.slippageBps) / 1e4 });
    if (v.close) return true;
    if (v.stop !== stop) x.lockStop = v.stop;
    return false;
  };
  let exit: number | null = null, reason = '', exitFee = c.takerFee;
  if (short ? b.o >= stop : b.o <= stop) { exit = adv(b.o); reason = locked ? 'profit_lock' : 'stop_gap'; }
  else if (short ? b.h >= stop : b.l <= stop) { exit = adv(stop); reason = locked ? 'profit_lock' : 'stop'; }
  else if (c.style === 'limit') {
    if (!filledThisBar && (short ? b.l < x.target : b.h > x.target)) { exit = x.target; reason = 'target'; exitFee = c.makerFee; }
    else if (timeUp()) { exit = adv(b.c); reason = 'time_stop'; }
  }
  else if (short ? b.l <= x.target : b.h >= x.target) { exit = adv(x.target); reason = 'target'; }
  else if (timeUp()) { exit = adv(b.c); reason = 'time_stop'; }
  if (exit === null) return x;
  const gross = (short ? entry - exit : exit - entry) / entry;
  const fees = x.entryFee + (exitFee * exit) / entry;
  const borrow = short ? c.borrowPer4h * (1 + Math.floor(Math.max(0, b.t - x.entryT!) / BORROW_PERIOD_MS)) : 0;
  const ret = gross - fees - borrow;
  const risk = Math.abs(entry - x.stop) / entry;
  return { ...x, status: 'closed', exitT: b.t, exit, exitReason: reason, ret, rMult: risk > 0 ? ret / risk : null };
}

/** Fees for re-costing a shadow as a linear perpetual future (maker for resting limit fills and limit targets). */
export interface FuturesCosts { makerFee: number; takerFee: number }

/**
 * The same closed shadow trade, costed as a perpetual future instead of spot: identical fills, exits and maker/taker
 * roles (the simulation never depends on fees), futures fees, no borrow fee (shorting a perp borrows nothing), and
 * funding. fundingRelSum is the sum of the venue's hourly relative funding rates at each hour the position was open;
 * a positive rate is paid by longs and received by shorts. The price path is the spot one, so basis moves are ignored.
 */
export function futuresReturn(s: Shadow, style: ShadowCosts['style'], fut: FuturesCosts, fundingRelSum: number): { ret: number; rMult: number | null } | null {
  if (s.status !== 'closed' || s.entry === null || s.exit === null) return null;
  const short = s.direction === 'short';
  const gross = (short ? s.entry - s.exit : s.exit - s.entry) / s.entry;
  const entryFee = style === 'limit' ? fut.makerFee : fut.takerFee;
  const exitFee = style === 'limit' && s.exitReason === 'target' ? fut.makerFee : fut.takerFee;
  const ret = gross - entryFee - (exitFee * s.exit) / s.entry - (short ? -1 : 1) * fundingRelSum;
  const risk = Math.abs(s.entry - s.stop) / s.entry;
  return { ret, rMult: risk > 0 ? ret / risk : null };
}
