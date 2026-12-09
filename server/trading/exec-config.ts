// Execution assumptions shared by the paper engine and the backtester, so research is costed the same way the
// paper engine trades. ASSUMPTIONS: set both fees to your venue tier. 0.15% maker / 0.25% taker is roughly a
// mid-volume Coinbase Advanced tier; base retail tiers are considerably higher.
export const EXEC = {
  takerFee: Number(process.env.AXON_TAKER_FEE ?? 0.0025),
  makerFee: Number(process.env.AXON_MAKER_FEE ?? 0.0015),
  orderStyle: (process.env.AXON_ORDER_STYLE === 'market' ? 'market' : 'limit') as 'market' | 'limit',
  // ASSUMPTION for paper shorts: borrowing the coin costs this fraction of the entry notional when the short opens
  // and again every 4 hours it stays open (shaped like a margin venue's rollover fee). Set it to your venue's rate.
  borrowFeePer4h: Number(process.env.AXON_BORROW_FEE_4H ?? 0.0002),
};

/** Slippage assumed on a market (taker) fill, in basis points: research backtests and shadow trades charge it. */
export const SLIPPAGE_BPS = 3;
/** What a losing round trip costs as a fraction of price: maker limit entry, taker stop exit, slippage on the stop. */
export const ROUND_TRIP_COST = EXEC.makerFee + EXEC.takerFee + (2 * SLIPPAGE_BPS) / 1e4;
/** No stop sits closer to the entry than this many round-trip costs (see applyCostFloor in strategies.ts). */
export const STOP_COST_MULT = Math.max(0, Number(process.env.AXON_STOP_COST_MULT ?? 4) || 0);

export const BORROW_PERIOD_MS = 4 * 3600_000;
/** Modelled borrow cost of a short: one period at open plus one per full 4 h held. */
export const borrowFee = (entryNotional: number, heldMs: number, rate = EXEC.borrowFeePer4h) =>
  entryNotional * rate * (1 + Math.floor(Math.max(0, heldMs) / BORROW_PERIOD_MS));
