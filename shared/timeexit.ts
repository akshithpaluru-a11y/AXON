// What a trade does when its time stop comes. Pure, so the backtester, the shadow tracker and the live paper engine
// all apply the same rule.
//
//   close: exit at market once the hold time is up (AXON's rule until Dec 2026).
//   keep:  past the hold time, a trade that is flat or losing exits; a winner keeps its stop and runs on.
//   lock:  like keep, but each check ratchets a winner's stop to lock in lockFrac of the open gain, never less than
//          break-even after costs (pad), so a trade kept open past its timer can no longer turn into a loss.
//   hold:  ignore the clock until the hard cap, winners and losers alike.
// Every mode exits at market once the trade has been open cap times its hold time.
//
// Dec 2026 backtest (futures fees, all 25 strategies, the recent 5m/15m/1h cache and two years of 1h bars split by
// year): 'lock' with lockFrac 0.5 and cap 3 beat 'close' on net R per trade in 24 strategy/period sets and lost in 11.
// It is a small edge (a few hundredths of R per trade). It helped the trend and breakout strategies most and the
// mean-reversion ones least, which lost a little. 'hold' was a coin flip (22 better, 21 worse).

/** pad: the round-trip cost as a fraction of the entry (a trade must be up more than that to count as a winner). When
 *  absent, the backtester uses its own fee settings. */
export interface TimeExit { mode: 'close' | 'keep' | 'lock' | 'hold'; cap: number; lockFrac: number; pad?: number }

export const CLOSE_AT_TIME: TimeExit = { mode: 'close', cap: 1, lockFrac: 0 };

/**
 * Decide at one check after the hold time is up. held and maxHold share a unit (bars or ms). pad is the round-trip
 * cost as a fraction of the entry. stop is the stop in force now. Returns close, or the stop to use from now on
 * (unchanged for keep and hold, ratcheted for lock).
 */
export function afterTimeStop(te: TimeExit, o: { short: boolean; entry: number; stop: number; price: number; held: number; maxHold: number; pad: number }):
  { close: true } | { close: false; stop: number } {
  if (o.held < o.maxHold) return { close: false, stop: o.stop };
  if (te.mode === 'close' || o.held >= Math.max(1, te.cap) * o.maxHold) return { close: true };
  if (te.mode === 'hold') return { close: false, stop: o.stop };
  const gain = o.short ? o.entry - o.price : o.price - o.entry, pad = o.pad * o.entry;
  if (!(gain > pad)) return { close: true };
  if (te.mode === 'keep') return { close: false, stop: o.stop };
  const lock = Math.max(pad, te.lockFrac * gain);
  return { close: false, stop: o.short ? Math.min(o.stop, o.entry - lock) : Math.max(o.stop, o.entry + lock) };
}
