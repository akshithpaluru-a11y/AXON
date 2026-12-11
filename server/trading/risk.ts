// Independent deterministic pre-trade risk gate. Pure function of (intent, account state, market state, policy).
// It fails closed: any missing/stale critical input rejects the order. No LLM or agent can modify the policy;
// policy changes go through the operator API, are versioned and audited.
import type { BookSnapshot, Mode } from '../../shared/types';
import { walkBook } from '../market/book';

export interface RiskPolicy {
  maxOpenPositions: number;
  riskPerTradePct: number;        // equity fraction risked between entry and stop
  maxPositionPct: number;         // single position notional / equity
  maxAssetPct: number;            // concentration per asset
  maxGrossExposurePct: number;
  maxCorrelatedPct: number;       // exposure in assets with corr > corrThreshold to the new asset
  corrThreshold: number;
  maxCorrelatedSameSide: number;  // open positions (and resting entries) on the same side in assets correlated with the new one
  maxDailyLossPct: number;        // halt new entries after this realized+unrealized daily loss
  maxDrawdownPct: number;         // halt new entries beyond this drawdown from peak equity
  maxSpreadBps: number;
  maxSpreadStopFrac: number;      // the spread limit widens to this fraction of the stop distance (wide-stop trades), ...
  maxSpreadBpsCeiling: number;    // ... but never past this many bps
  maxSlippageBps: number;         // estimated book-walk slippage vs mid
  maxBookParticipation: number;   // order notional / visible depth on the side within 50 bps
  minBookFitFrac: number;         // an entry too big for the book shrinks to fit if at least this fraction of it is left (1 = never shrink)
  maxQuoteAgeMs: number;
  signalTtlMs: number;
  cooldownMs: number;             // per instrument after an exit
  maxOrdersPerHour: number;
  maxCostToTarget: number;        // round-trip cost / (target - entry)
  leverage: number;               // paper default 1 (no leverage)
  limitEntryTtlMs: number;        // resting limit entries are cancelled after this (unfilled remainder)
  allowShort: number;             // 1 = the bot may open paper shorts (sell first, buy back later); 0 = long only
}

export const DEFAULT_POLICY: RiskPolicy = {
  maxOpenPositions: 5, riskPerTradePct: 0.005, maxPositionPct: 0.15, maxAssetPct: 0.15, maxGrossExposurePct: 0.6,
  maxCorrelatedPct: 0.35, corrThreshold: 0.8, maxCorrelatedSameSide: 2, maxDailyLossPct: 0.02, maxDrawdownPct: 0.08, maxSpreadBps: 12,
  maxSpreadStopFrac: 0, maxSpreadBpsCeiling: 50, maxSlippageBps: 15, maxBookParticipation: 0.1, minBookFitFrac: 1, maxQuoteAgeMs: 5000, signalTtlMs: 90_000, cooldownMs: 15 * 60_000,
  maxOrdersPerHour: 10, maxCostToTarget: 0.35, leverage: 1, limitEntryTtlMs: 120_000, allowShort: 1,
};

export interface OrderIntent {
  clientOrderId: string;
  instrumentId: string;
  asset: string;
  side: 'buy' | 'sell';           // an entry with side 'sell' opens a short; its stop sits above and its target below
  purpose: 'entry' | 'exit';
  refPrice: number;               // for limit orders this is the limit price
  orderType?: 'market' | 'limit'; // default market
  limitPrice?: number;            // post-only: must not cross the opposite best price
  stop?: number;
  target?: number;
  strategyId: string;
  createdAt: number;
  mode: Mode;
}

export interface RiskState {
  now: number;
  killed: boolean;
  mode: Mode;
  equity: number;
  peakEquity: number;
  dayStartEquity: number;
  positions: { asset: string; instrumentId: string; notional: number; short?: boolean }[];
  workingOrders: number;
  ordersLastHour: number;
  seenClientOrderIds: Set<string>;
  lastExitAt: Map<string, number>;
  strategyApproved: boolean;
  venueLive: boolean;
  book: BookSnapshot | null;
  correlations: Record<string, number>;   // corr of new asset with each held asset
  feeRate: number;                // taker
  makerFeeRate?: number;          // resting (limit) fills; defaults to the taker rate if absent
  sizeMult?: number;              // adaptive bet size for this strategy; clamped to (0, 1], so it can only shrink risk
  sizeReason?: string;            // why the size is below the adaptive multiplier (research evidence cap), for the audit trail
  borrowFeeRate?: number;         // shorts: modelled borrow fee per period, counted once in the cost check
  operator?: boolean;             // the operator's own trade: the re-entry cooldown (meant against strategy churn) does not apply
  operatorRiskPct?: number;       // operator trades: risk this share of equity instead of riskPerTradePct (at most maxDailyLossPct)
}

export interface Check { name: string; pass: boolean; detail: string; value?: number; limit?: number }
export interface RiskDecision { approved: boolean; qty: number; notional: number; checks: Check[]; estFillPrice: number | null; estSlippageBps: number | null }

export function evaluateRisk(intent: OrderIntent, s: RiskState, p: RiskPolicy): RiskDecision {
  const checks: Check[] = [];
  const add = (name: string, pass: boolean, detail: string, value?: number, limit?: number) => checks.push({ name, pass, detail, value, limit });
  const isExit = intent.purpose === 'exit';
  const short = !isExit && intent.side === 'sell';
  const borrow = short ? intent.refPrice * (s.borrowFeeRate ?? 0) : 0; // one borrow period, per unit

  add('kill_switch', !s.killed || isExit, s.killed ? 'kill switch engaged: new entries blocked' : 'off');
  add('mode', s.mode === 'paper', s.mode === 'paper' ? 'paper mode' : `mode ${s.mode} not permitted in this build`);
  add('duplicate', !s.seenClientOrderIds.has(intent.clientOrderId), `clientOrderId ${intent.clientOrderId}`);
  add('venue_health', s.venueLive, s.venueLive ? 'reference venue live' : 'reference venue not live');
  const book = s.book;
  const bookOk = !!book && book.valid && book.bids.length > 0 && book.asks.length > 0;
  add('book_valid', bookOk, bookOk ? 'L2 book valid' : `book unavailable: ${book?.reason ?? 'none'}`);
  const age = book ? s.now - book.ts : Infinity;
  add('data_freshness', age <= p.maxQuoteAgeMs, `book age ${Math.round(age)}ms`, age, p.maxQuoteAgeMs);

  let qty = 0, notional = 0, estFill: number | null = null, slipBps: number | null = null;
  let spreadCap = p.maxSpreadBps, spreadWhy = '';
  if (!isExit) {
    add('strategy_approved', s.strategyApproved, s.strategyApproved ? 'strategy approved for paper' : 'strategy not approved for this mode');
    add('signal_ttl', s.now - intent.createdAt <= p.signalTtlMs, `signal age ${Math.round((s.now - intent.createdAt) / 1000)}s`, s.now - intent.createdAt, p.signalTtlMs);
    const dd = s.peakEquity > 0 ? (s.peakEquity - s.equity) / s.peakEquity : 0;
    add('max_drawdown', dd <= p.maxDrawdownPct, `drawdown ${(dd * 100).toFixed(2)}%`, dd, p.maxDrawdownPct);
    const dl = s.dayStartEquity > 0 ? (s.dayStartEquity - s.equity) / s.dayStartEquity : 0;
    add('daily_loss', dl <= p.maxDailyLossPct, `daily loss ${(dl * 100).toFixed(2)}%`, dl, p.maxDailyLossPct);
    add('open_positions', s.positions.length < p.maxOpenPositions, `${s.positions.length} open`, s.positions.length, p.maxOpenPositions);
    add('order_rate', s.ordersLastHour < p.maxOrdersPerHour, `${s.ordersLastHour} orders in last hour`, s.ordersLastHour, p.maxOrdersPerHour);
    const lastExit = s.lastExitAt.get(intent.instrumentId);
    add('cooldown', !!s.operator || !lastExit || s.now - lastExit >= p.cooldownMs, lastExit ? `last exit ${Math.round((s.now - lastExit) / 60000)}m ago${s.operator ? ' (operator trade: no cooldown)' : ''}` : 'none');
    add('already_holding', !s.positions.some((x) => x.instrumentId === intent.instrumentId), 'one position per instrument');

    if (short) add('short_allowed', p.allowShort >= 1, p.allowShort >= 1 ? 'short entry (paper only): sell now, buy back to close; borrow fee modelled' : 'shorting is off in the risk policy (allowShort = 0)');
    const stopDist = intent.stop !== undefined ? (short ? intent.stop - intent.refPrice : intent.refPrice - intent.stop) : NaN;
    add('stop_defined', Number.isFinite(stopDist) && stopDist > 0, `stop distance ${Number.isFinite(stopDist) ? `${+stopDist.toPrecision(6)} (${((stopDist / intent.refPrice) * 100).toFixed(2)}%)${short ? ', stop above entry' : ''}` : 'undefined'}`);
    if (Number.isFinite(stopDist) && stopDist > 0 && s.equity > 0) {
      const m = Math.min(1, Math.max(0.01, s.sizeMult ?? 1));
      if (s.sizeMult !== undefined) add('adaptive_size', true, `bet size ${(m * 100).toFixed(0)}% of normal (can only shrink risk)${s.sizeReason ? `: ${s.sizeReason}` : ''}`, m, 1);
      const riskPct = s.operatorRiskPct !== undefined ? Math.min(Math.max(0, s.operatorRiskPct), p.maxDailyLossPct) : p.riskPerTradePct;
      if (s.operatorRiskPct !== undefined) add('operator_size', true, `operator trade risks ${(riskPct * 100).toFixed(2)}% of equity (policy default ${(p.riskPerTradePct * 100).toFixed(2)}%; capped at the daily loss limit and the position cap)`, riskPct, p.maxDailyLossPct);
      const byRisk = (s.equity * riskPct) / stopDist;
      const byNotional = (s.equity * p.maxPositionPct * p.leverage) / intent.refPrice;
      qty = Math.min(byRisk, byNotional) * m; // the adaptive multiplier scales the final size (m ≤ 1)
      notional = qty * intent.refPrice;
      // A wide stop makes a wide spread cheap: on a 4% stop, 20 bps of spread is 5% of the risk. The limit widens with
      // the stop (maxSpreadStopFrac of it, never past maxSpreadBpsCeiling); a tight-stop trade keeps maxSpreadBps.
      const stopBps = (stopDist / intent.refPrice) * 1e4;
      const wide = Math.min(p.maxSpreadBpsCeiling, p.maxSpreadStopFrac * stopBps);
      if (wide > spreadCap) { spreadCap = wide; spreadWhy = ` (limit ${wide.toFixed(1)} bps: ${(p.maxSpreadStopFrac * 100).toFixed(0)}% of the ${(stopBps / 100).toFixed(1)}% stop)`; }
      // A thin book: an order bigger than maxBookParticipation of the depth it meets would not fill as modelled. Rather
      // than refuse the trade, shrink it to fit (like adaptive_size, this can only shrink risk), unless less than
      // minBookFitFrac of the normal size is left; then book_participation below refuses it as before.
      if (bookOk && book && qty > 0) {
        const mid0 = (book.bids[0].p + book.asks[0].p) / 2;
        const lv = (intent.side === 'buy') === (intent.orderType === 'limit') ? book.bids : book.asks; // limit joins its side, market takes the other
        const depth = lv.filter((l) => Math.abs(l.p - mid0) / mid0 <= 0.005).reduce((a, l) => a + l.p * l.s, 0);
        const fit = (p.maxBookParticipation * depth) / intent.refPrice;
        if (fit < qty && fit >= qty * p.minBookFitFrac) {
          add('book_fit', true, `order shrunk to ${((fit / qty) * 100).toFixed(0)}% of normal size to fit the book (${(p.maxBookParticipation * 100).toFixed(0)}% of $${Math.round(depth)} within 50 bps)`, fit / qty, 1);
          qty = fit * (1 - 1e-9);
          notional = qty * intent.refPrice;
        }
      }
    }
    const assetExp = s.positions.filter((x) => x.asset === intent.asset).reduce((a, x) => a + x.notional, 0);
    add('asset_concentration', (assetExp + notional) / s.equity <= p.maxAssetPct + 1e-9, `asset exposure ${(((assetExp + notional) / s.equity) * 100).toFixed(1)}%`, (assetExp + notional) / s.equity, p.maxAssetPct);
    const gross = s.positions.reduce((a, x) => a + x.notional, 0) + notional;
    add('gross_exposure', gross / s.equity <= p.maxGrossExposurePct + 1e-9, `gross ${((gross / s.equity) * 100).toFixed(1)}%`, gross / s.equity, p.maxGrossExposurePct);
    const corrExp = s.positions.filter((x) => (s.correlations[x.asset] ?? 0) > p.corrThreshold).reduce((a, x) => a + x.notional, 0) + notional;
    add('correlated_exposure', corrExp / s.equity <= p.maxCorrelatedPct + 1e-9, `correlated exposure ${((corrExp / s.equity) * 100).toFixed(1)}%`, corrExp / s.equity, p.maxCorrelatedPct);
    // Small bets add up: one market move took four correlated longs opened in the same minute (Dec 8, 23:10). Count them.
    const sameSide = s.positions.filter((x) => (s.correlations[x.asset] ?? 0) > p.corrThreshold && !!x.short === short).length;
    add('correlated_same_side', sameSide < p.maxCorrelatedSameSide, `${sameSide} correlated ${short ? 'short' : 'long'} position${sameSide === 1 ? '' : 's'} open or resting`, sameSide, p.maxCorrelatedSameSide);
  }

  const isLimit = intent.orderType === 'limit';
  if (bookOk && book) {
    const mid = (book.bids[0].p + book.asks[0].p) / 2;
    const spread = ((book.asks[0].p - book.bids[0].p) / mid) * 1e4;
    add('spread', spread <= spreadCap || isExit, `spread ${spread.toFixed(2)} bps${spreadWhy}`, spread, spreadCap);
    if (!isExit && isLimit) {
      const lp = intent.limitPrice;
      const opp = intent.side === 'buy' ? book.asks[0].p : book.bids[0].p;
      const okLp = lp !== undefined && lp > 0 && (intent.side === 'buy' ? lp < opp : lp > opp) && Math.abs(lp - intent.refPrice) < 1e-9 * lp;
      add('limit_price', okLp, `post-only ${intent.side} limit ${lp} vs best ${intent.side === 'buy' ? 'ask' : 'bid'} ${opp}`);
    }
    if (!isExit && qty > 0 && isLimit) {
      // A resting order takes no liquidity: size it against the depth it joins, assume no slippage, and say plainly
      // that the fill is not guaranteed. The cost check prices the trade's WINNING path, which is what the target
      // distance pays for: maker fee in, and maker fee out, because in limit style the take-profit rests as a limit
      // order (paper engine placeTarget; backtester target fills). Stops are market orders, but they are the loss path.
      const levels = intent.side === 'buy' ? book.bids : book.asks;
      const sideDepth = levels.filter((l) => Math.abs(l.p - mid) / mid <= 0.005).reduce((a, l) => a + l.p * l.s, 0);
      add('book_participation', sideDepth > 0 && notional / sideDepth <= p.maxBookParticipation, `order ${(notional / Math.max(sideDepth, 1) * 100).toFixed(1)}% of resting depth it joins within 50 bps`, notional / Math.max(sideDepth, 1), p.maxBookParticipation);
      estFill = intent.refPrice; slipBps = 0;
      add('slippage', true, 'limit order: fills at the limit price or not at all (fill not guaranteed)');
      if (intent.target !== undefined) {
        const maker = s.makerFeeRate ?? s.feeRate;
        const roundTrip = intent.refPrice * (maker + maker) + borrow;
        const reward = short ? intent.refPrice - intent.target : intent.target - intent.refPrice;
        const ratio = reward > 0 ? roundTrip / reward : Infinity;
        add('cost_vs_target', ratio <= p.maxCostToTarget, `round-trip cost ${(ratio * 100).toFixed(0)}% of target distance (maker in, maker take-profit out${short ? ', plus borrow' : ''})`, ratio, p.maxCostToTarget);
      }
    } else if (!isExit && qty > 0) {
      const levels = intent.side === 'buy' ? book.asks : book.bids;
      const w = walkBook(levels, qty);
      const sideDepth = levels.filter((l) => Math.abs(l.p - mid) / mid <= 0.005).reduce((a, l) => a + l.p * l.s, 0);
      add('book_participation', sideDepth > 0 && notional / sideDepth <= p.maxBookParticipation, `order ${(notional / Math.max(sideDepth, 1) * 100).toFixed(1)}% of visible depth within 50 bps`, notional / Math.max(sideDepth, 1), p.maxBookParticipation);
      if (w && w.filled >= qty * 0.999) {
        estFill = w.avg;
        slipBps = (Math.abs(w.avg - mid) / mid) * 1e4;
        add('slippage', slipBps <= p.maxSlippageBps, `est. slippage ${slipBps.toFixed(2)} bps vs mid`, slipBps, p.maxSlippageBps);
        if (intent.target !== undefined) {
          const roundTrip = w.avg * s.feeRate * 2 + Math.abs(w.avg - mid) * 2 + borrow;
          const reward = short ? w.avg - intent.target : intent.target - w.avg;
          const ratio = reward > 0 ? roundTrip / reward : Infinity;
          add('cost_vs_target', ratio <= p.maxCostToTarget, `round-trip cost ${(ratio * 100).toFixed(0)}% of target distance${short ? ' (plus borrow)' : ''}`, ratio, p.maxCostToTarget);
        }
      } else {
        add('liquidity', false, 'visible book cannot fill the order size');
      }
    }
  }
  return { approved: checks.every((c) => c.pass), qty, notional, checks, estFillPrice: estFill, estSlippageBps: slipBps };
}
