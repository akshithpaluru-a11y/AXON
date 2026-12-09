// Execution assumptions shared by the paper engine and the backtester, so research is costed the same way the
// paper engine trades. AXON_VENUE picks which market the paper account trades (default futures):
//   futures  linear perpetual futures at 1x (no leverage). Low fees; a short borrows nothing; every open position pays
//            (longs) or receives (shorts) the perp's hourly funding, taken from Kraken Futures.
//   spot     the coin itself. Higher fees; a paper short pays a modelled borrow fee instead of funding.
// ASSUMPTIONS: the fee numbers are typical low-volume tiers, not a quote from any one venue. AXON_MAKER_FEE,
// AXON_TAKER_FEE and AXON_BORROW_FEE_4H override them.
import { CLOSE_AT_TIME, type TimeExit } from '../../shared/timeexit';

export type Venue = 'futures' | 'spot';
export const VENUE: Venue = process.env.AXON_VENUE === 'spot' ? 'spot' : 'futures';
export const VENUE_FEES: Record<Venue, { makerFee: number; takerFee: number; borrowFeePer4h: number }> = {
  // roughly a mid-volume Coinbase Advanced tier; base retail tiers are considerably higher
  spot: { makerFee: 0.0015, takerFee: 0.0025, borrowFeePer4h: 0.0002 },
  // roughly a low-volume tier on a crypto perpetual-futures venue
  futures: { makerFee: 0.0002, takerFee: 0.0005, borrowFeePer4h: 0 },
};
export const EXEC = {
  venue: VENUE,
  takerFee: Number(process.env.AXON_TAKER_FEE ?? VENUE_FEES[VENUE].takerFee),
  makerFee: Number(process.env.AXON_MAKER_FEE ?? VENUE_FEES[VENUE].makerFee),
  orderStyle: (process.env.AXON_ORDER_STYLE === 'market' ? 'market' : 'limit') as 'market' | 'limit',
  // spot shorts: borrowing the coin costs this fraction of the entry notional when the short opens and again every
  // 4 hours it stays open (shaped like a margin venue's rollover fee). 0 on futures.
  borrowFeePer4h: Number(process.env.AXON_BORROW_FEE_4H ?? VENUE_FEES[VENUE].borrowFeePer4h),
  /** Open positions pay or receive the perpetual's funding (futures only). */
  funding: VENUE === 'futures',
};

/** Slippage assumed on a market (taker) fill, in basis points: research backtests and shadow trades charge it. */
export const SLIPPAGE_BPS = 3;
/** What a losing round trip costs as a fraction of price: maker limit entry, taker stop exit, slippage on the stop. */
export const ROUND_TRIP_COST = EXEC.makerFee + EXEC.takerFee + (2 * SLIPPAGE_BPS) / 1e4;
/** When a trade's hold time is up: a flat or losing trade exits; a winner stays open with its stop ratcheted to lock in
 *  half the open gain (at least break-even after costs), until 3x the hold time. Evidence in shared/timeexit.ts.
 *  AXON_TIME_EXIT=close restores closing every trade at the timer. */
export const TIME_EXIT: TimeExit = process.env.AXON_TIME_EXIT === 'close' ? CLOSE_AT_TIME : { mode: 'lock', cap: 3, lockFrac: 0.5, pad: ROUND_TRIP_COST };
/** No stop sits closer to the entry than this many round-trip costs (see applyCostFloor in strategies.ts). */
export const STOP_COST_MULT = Math.max(0, Number(process.env.AXON_STOP_COST_MULT ?? 4) || 0);

export const BORROW_PERIOD_MS = 4 * 3600_000;
/** Modelled borrow cost of a short: one period at open plus one per full 4 h held. */
export const borrowFee = (entryNotional: number, heldMs: number, rate = EXEC.borrowFeePer4h) =>
  entryNotional * rate * (1 + Math.floor(Math.max(0, heldMs) / BORROW_PERIOD_MS));
