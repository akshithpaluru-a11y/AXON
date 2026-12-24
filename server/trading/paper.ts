// Paper execution engine (live-market paper trading). All state transitions are persisted; restarts recover
// positions and never blindly retry uncertain orders.
//
// Two order styles (AXON_ORDER_STYLE):
//  - limit (default): entries are post-only limit buys that join the best bid and rest; take-profits rest as limit
//    sells at the target. Both pay the maker fee. Stops and time stops are market orders (an exit must happen).
//  - market: entries walk the live asks after a simulated latency; every exit is a market order. Taker fees.
//
// Resting-order fill model (deliberately conservative; a touch is never a fill):
//  - only real trades printed AFTER the order became active can fill it;
//  - an order joins the back of the displayed queue at its price; same-price trades against our side first consume
//    that queue, and only the overflow fills us. Cancellations ahead of us are NOT credited (we cannot see them);
//  - a trade through our price (below a buy / above a sell) fills the remainder at our price;
//  - if the displayed book crosses our price (best ask <= our bid), we fill at our price up to the crossing size,
//    counting each displayed size once: only size added since the last sweep fills us again;
//  - trades with unknown aggressor side never consume queue; if our price level was not visible when we joined,
//    only trade-throughs and crosses fill us.
// Shorts (paper only): a short entry sells first and a buy closes it. Cash rises by the sale proceeds at entry and
// falls by the buy-back cost at exit; equity counts the open short as a liability marked at the best ASK.
// Carrying costs (exec-config.ts), charged at close and counted in unrealized P&L while open: on futures, funding at
// each hour boundary the position spans (a positive rate is paid by longs, received by shorts); on spot, a short's
// modelled borrow fee, one period at open plus one per 4 h held.
// LIVE TRADING IS NOT IMPLEMENTED IN THIS BUILD: there is no code path that sends orders to an exchange.
import type { Mode, Trade } from '../../shared/types';
import { getDb, audit, getSetting, setSetting, j, pj } from '../core/db';
import { Bus, isDemo, log, now, uid, round } from '../core/util';
import { ASSET_IDS, instrumentById, primaryId } from '../core/registry';
import { hub } from '../market/hub';
import { walkBook } from '../market/book';
import { EXEC, borrowFee, ROUND_TRIP_COST, TIME_EXIT } from './exec-config';
import { afterTimeStop } from '../../shared/timeexit';
import { sizeMultiplier } from './adaptive';
import { evidenceSizeCap, fundingSum } from './shadow';
import { places, volumeTilt } from './volume-tilt';
import { bars } from '../analytics/bars';
import { entryTtlMs, strategyBarMs } from './strategies';
import { DEFAULT_POLICY, evaluateRisk, type OrderIntent, type RiskDecision, type RiskPolicy } from './risk';


/** Bet size for a strategy: its adaptive multiplier (shrinks after losses), capped further when research evidence says
 *  the strategy loses after costs, then halved for a buy outside the ten most traded coins (volume-tilt.ts). All are ≤ 1,
 *  so the risk gate's size can only shrink. */
function betSize(strategyId: string | undefined, asset: string, side: 'buy' | 'sell'): { sizeMult: number; sizeReason?: string } {
  if (!strategyId) return { sizeMult: 1 };
  const adaptive = sizeMultiplier(strategyId);
  const ev = evidenceSizeCap(strategyId);
  const tilt = volumeTilt(asset, side, side === 'buy' ? places(now(), ASSET_IDS, bars) : null);
  return { sizeMult: Math.min(ev.cap, adaptive) * tilt.mult, sizeReason: [ev.cap < adaptive ? ev.reason : null, tilt.reason].filter(Boolean).join('; ') || undefined };
}

export const PAPER_CONFIG = {
  startingCash: 100_000,
  takerFee: EXEC.takerFee, // see exec-config.ts: both fees are assumptions to set to your venue tier
  makerFee: EXEC.makerFee,
  latencyMs: 250,
  orderStyle: EXEC.orderStyle,
};

export type OrderStatus = 'new' | 'rejected' | 'approved' | 'submitted' | 'working' | 'filled' | 'partially_filled' | 'cancelled';
const TERMINAL: OrderStatus[] = ['rejected', 'filled', 'partially_filled', 'cancelled'];
const ALLOWED: Record<OrderStatus, OrderStatus[]> = {
  new: ['approved', 'rejected', 'cancelled'], approved: ['submitted', 'cancelled'],
  submitted: ['working', 'filled', 'partially_filled', 'cancelled', 'rejected'],
  working: ['working', 'filled', 'partially_filled', 'cancelled'], // working -> working records a partial fill
  rejected: [], filled: [], partially_filled: [], cancelled: [],
};

export interface Position {
  id: string; instrument: string; asset: string; side: 'long' | 'short'; qty: number; entry_price: number; opened_at: number;
  stop: number; take_profit: number; time_stop_at: number; strategy: string; agent: string; fees: number;
  status: 'open' | 'closed'; mfe: number; mae: number; entry_order_id: string; exit_reason?: string; meta?: any;
}

export interface EntryRequest {
  intent: OrderIntent;
  agent: string;
  confidence: number;
  rationale: string;
  evidence: unknown;
  invalidation: string;
  timeStopAt: number;
  strategyApproved: boolean;
  correlations: Record<string, number>;
  candidateId?: string;
  /** Set for the operator's own trades (trading/manual.ts): no strategy cooldown or adaptive bet size; riskPct (if
   *  given) replaces the policy's risk per trade, still capped by the position cap and every other check. */
  operator?: { riskPct?: number };
}

/** A resting limit order (entry buy or take-profit sell). */
export interface WorkingOrder {
  orderId: string; kind: 'entry' | 'target'; instrument: string; side: 'buy' | 'sell'; price: number;
  qty: number; filled: number;
  queueAhead: number | null;   // displayed size ahead of us at our price; null = level not visible when we joined
  activeAt: number;            // trades before this cannot fill us (placement + simulated latency)
  expiresAt: number | null;
  positionId?: string;
  req?: EntryRequest;
  /** Crossing size (displayed opposite-side size at or through our price) already filled against. The sweep runs
   *  every 250 ms, so without this an unchanged book fills the same displayed size again on every pass. */
  crossTaken?: number;
}

export const paperBus = new Bus<{ order: any; fill: any; position: Position; risk: { decision: RiskDecision; intent: OrderIntent } }>();

const near = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(b));

class PaperEngine {
  cash = PAPER_CONFIG.startingCash;
  realized = 0;
  positions = new Map<string, Position>();
  working = new Map<string, WorkingOrder>();
  lastExitAt = new Map<string, number>();
  peakEquity = PAPER_CONFIG.startingCash;
  dayStart = { day: -1, equity: PAPER_CONFIG.startingCash };
  policy: RiskPolicy = DEFAULT_POLICY;
  policyVersion = 0;
  killed = false;
  mode: Mode = 'paper';
  exitsInFlight = new Set<string>();
  latency: number[] = [];

  init() {
    const db = getDb();
    const pol = db.query('SELECT version, policy FROM risk_policy ORDER BY version DESC LIMIT 1').get() as { version: number; policy: string } | null;
    if (pol) { this.policy = { ...DEFAULT_POLICY, ...pj(pol.policy) }; this.policyVersion = pol.version; }
    else { db.query('INSERT INTO risk_policy (version, ts, policy, changed_by, note) VALUES (1, ?, ?, ?, ?)').run(now(), j(DEFAULT_POLICY), 'system', 'default policy'); this.policyVersion = 1; }
    this.killed = getSetting('kill_switch', false);
    const acct = getSetting('paper_account', { cash: PAPER_CONFIG.startingCash, realized: 0, peak: PAPER_CONFIG.startingCash });
    this.cash = acct.cash; this.realized = acct.realized; this.peakEquity = acct.peak;
    this.positions.clear(); this.working.clear();
    for (const r of db.query("SELECT * FROM positions WHERE status='open' AND mode='paper'").all() as any[]) this.positions.set(r.id, { ...r, meta: pj(r.meta) });
    // Recovery: non-terminal orders from a previous process (including resting limits) are not retried; they are
    // cancelled with a reason. Open positions then get a fresh resting take-profit in limit style.
    const stuck = db.query(`SELECT id, status, filled_qty FROM orders WHERE status NOT IN ('rejected','filled','partially_filled','cancelled')`).all() as any[];
    for (const o of stuck) this.transition(o.id, o.status, o.filled_qty > 0 && o.status === 'working' ? 'partially_filled' : 'cancelled', 'restart_recovery: outcome unknown, not retried');
    if (PAPER_CONFIG.orderStyle === 'limit') for (const p of this.positions.values()) this.placeTarget(p);
    return { positions: this.positions.size, recoveredOrders: stuck.length };
  }

  private persistAccount() { setSetting('paper_account', { cash: this.cash, realized: this.realized, peak: this.peakEquity }); }

  private transition(orderId: string, from: OrderStatus, to: OrderStatus, detail = '') {
    if (!ALLOWED[from]?.includes(to)) throw new Error(`illegal order transition ${from} -> ${to}`);
    const db = getDb();
    db.query('UPDATE orders SET status=?, updated_at=? WHERE id=? AND status=?').run(to, now(), orderId, from);
    db.query('INSERT INTO order_events (order_id, ts, from_status, to_status, detail) VALUES (?,?,?,?,?)').run(orderId, now(), from, to, detail);
  }

  /** Conservative mark: longs at the best bid (what a sale gets), shorts at the best ask (what a buy-back costs). */
  markPrice(instrumentId: string, side: 'long' | 'short' = 'long'): number | null {
    const b = hub.books.get(instrumentId);
    const top = side === 'short' ? b?.asks[0] : b?.bids[0];
    if (b?.valid && top) return top.p;
    return hub.tickers.get(instrumentId)?.last ?? null;
  }

  /** Carrying cost a position has run up so far (charged when it closes; negative = a credit). Futures: funding on the
   *  entry notional. Spot: a short's modelled borrow fee, 0 for longs. */
  accruedCarry(p: Position, qty = p.qty) {
    if (EXEC.funding) return (p.side === 'short' ? -1 : 1) * fundingSum(p.asset, p.opened_at, now()).sum * p.entry_price * qty;
    return p.side === 'short' ? borrowFee(p.entry_price * qty, now() - p.opened_at) : 0;
  }

  equity() {
    let unreal = 0, exposure = 0, value = 0;
    for (const p of this.positions.values()) {
      const m = this.markPrice(p.instrument, p.side) ?? p.entry_price;
      const dir = p.side === 'short' ? -1 : 1;
      const carry = this.accruedCarry(p);
      unreal += dir * (m - p.entry_price) * p.qty - carry;
      exposure += m * p.qty; // gross: longs and shorts both count
      value += dir * m * p.qty - carry;
    }
    return { equity: this.cash + value, cash: this.cash, unrealized: unreal, exposure, realized: this.realized };
  }

  /** True while anything needs monitoring (open positions or resting orders). */
  hasActivity() { return this.positions.size > 0 || this.working.size > 0; }

  private dayStartEquity(eq: number) {
    const d = Math.floor(now() / 86_400_000);
    if (d !== this.dayStart.day) {
      const row = getDb().query('SELECT equity FROM equity_snapshots WHERE mode=? AND ts>=? ORDER BY ts LIMIT 1').get('paper', d * 86_400_000) as { equity: number } | null;
      this.dayStart = { day: d, equity: row?.equity ?? eq };
    }
    return this.dayStart.equity;
  }

  /** Submit an entry. Runs the independent risk gate; only approved orders reach the simulated venue. */
  async submitEntry(req: EntryRequest): Promise<{ orderId: string; decision: RiskDecision }> {
    // The agent stops demo signals before this point; nothing else may open a trade there either.
    if (isDemo()) throw new Error('the public demo places no trades');
    const { intent } = req;
    const db = getDb();
    const eq = this.equity();
    this.peakEquity = Math.max(this.peakEquity, eq.equity);
    const seen = new Set<string>((db.query('SELECT client_order_id FROM orders WHERE client_order_id=?').all(intent.clientOrderId) as any[]).map((r) => r.client_order_id));
    const ordersLastHour = (db.query('SELECT COUNT(*) AS n FROM orders WHERE ts>? AND intent=?').get(now() - 3600_000, 'entry') as any).n;
    // Resting entries reserve exposure and count as holdings, so the gate cannot stack orders on one instrument.
    const reserved = [...this.working.values()].filter((w) => w.kind === 'entry' && !w.positionId)
      .map((w) => ({ asset: w.req!.intent.asset, instrumentId: w.instrument, notional: (w.qty - w.filled) * w.price, short: w.req!.intent.side === 'sell' }));
    const decision = evaluateRisk(intent, {
      now: now(), killed: this.killed, mode: this.mode, equity: eq.equity, peakEquity: this.peakEquity, dayStartEquity: this.dayStartEquity(eq.equity),
      positions: [...[...this.positions.values()].map((p) => ({ asset: p.asset, instrumentId: p.instrument, notional: (this.markPrice(p.instrument, p.side) ?? p.entry_price) * p.qty, short: p.side === 'short' })), ...reserved],
      workingOrders: this.working.size, ordersLastHour, seenClientOrderIds: seen, lastExitAt: this.lastExitAt, strategyApproved: req.strategyApproved,
      venueLive: hub.venueHealthy('coinbase'), book: hub.books.get(intent.instrumentId) ?? null, correlations: req.correlations,
      feeRate: PAPER_CONFIG.takerFee, makerFeeRate: PAPER_CONFIG.makerFee, ...(req.operator ? { operator: true, operatorRiskPct: req.operator.riskPct } : betSize(intent.strategyId, intent.asset, intent.side)), borrowFeeRate: EXEC.borrowFeePer4h,
    }, this.policy);
    const decisionId = uid('rd');
    db.query('INSERT INTO risk_decisions (id, ts, client_order_id, approved, checks, policy_version, mode) VALUES (?,?,?,?,?,?,?)').run(decisionId, now(), intent.clientOrderId, decision.approved ? 1 : 0, j(decision.checks), this.policyVersion, this.mode);
    paperBus.emit('risk', { decision, intent });
    if (seen.size) return { orderId: '', decision }; // duplicate: nothing persisted twice
    const isLimit = intent.orderType === 'limit';
    const orderId = uid('o');
    db.query(`INSERT INTO orders (id, client_order_id, ts, instrument, side, type, qty, limit_price, status, mode, intent, strategy, agent, confidence, rationale, evidence, invalidation, stop, take_profit, time_stop_at, updated_at, ref_price)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(orderId, intent.clientOrderId, now(), intent.instrumentId, intent.side, isLimit ? 'limit' : 'market', round(decision.qty), isLimit ? intent.limitPrice ?? null : null,
      'new', this.mode, 'entry', intent.strategyId, req.agent, req.confidence, req.rationale, j(req.evidence), req.invalidation, intent.stop ?? null, intent.target ?? null, req.timeStopAt, now(), intent.refPrice);
    db.query('INSERT INTO order_events (order_id, ts, from_status, to_status, detail) VALUES (?,?,?,?,?)').run(orderId, now(), null, 'new', `risk decision ${decisionId}`);
    if (!decision.approved) {
      const failed = decision.checks.filter((c) => !c.pass).map((c) => `${c.name}: ${c.detail}`).join('; ');
      this.transition(orderId, 'new', 'rejected', failed);
      db.query('UPDATE orders SET reject_reason=? WHERE id=?').run(failed, orderId);
      paperBus.emit('order', this.order(orderId));
      return { orderId, decision };
    }
    this.transition(orderId, 'new', 'approved', 'risk approved');
    if (isLimit) {
      const price = intent.limitPrice!;
      const ttl = entryTtlMs(intent.strategyId, this.policy.limitEntryTtlMs);
      this.transition(orderId, 'approved', 'submitted', `post-only limit ${intent.side}${intent.side === 'sell' ? ' (short)' : ''} @ ${price}`);
      const w: WorkingOrder = { orderId, kind: 'entry', instrument: intent.instrumentId, side: intent.side, price, qty: decision.qty, filled: 0,
        queueAhead: this.queueAt(intent.instrumentId, intent.side, price), activeAt: now() + PAPER_CONFIG.latencyMs, expiresAt: now() + ttl, req };
      this.working.set(orderId, w);
      this.transition(orderId, 'submitted', 'working', `resting; ${w.queueAhead === null ? 'queue unknown (level not visible): fills only on trade-through' : `queue ahead ${w.queueAhead}`}; expires in ${Math.round(ttl / 1000)}s`);
      paperBus.emit('order', this.order(orderId));
      return { orderId, decision };
    }
    this.transition(orderId, 'approved', 'submitted', `simulated latency ${PAPER_CONFIG.latencyMs}ms`);
    paperBus.emit('order', this.order(orderId));
    await Bun.sleep(PAPER_CONFIG.latencyMs);
    this.fillEntry(orderId, req, decision.qty);
    return { orderId, decision };
  }

  /** Displayed size at `price` on the side we join; 0 if we improve the best price; null if the level is not visible. */
  private queueAt(instrumentId: string, side: 'buy' | 'sell', price: number): number | null {
    const b = hub.books.get(instrumentId);
    if (!b?.valid) return null;
    const levels = side === 'buy' ? b.bids : b.asks;
    const lvl = levels.find((l) => near(l.p, price));
    if (lvl) return lvl.s;
    const best = levels[0]?.p;
    if (best === undefined) return 0;
    return (side === 'buy' ? price > best : price < best) ? 0 : null;
  }

  private fillEntry(orderId: string, req: EntryRequest, qty: number) {
    const db = getDb();
    const t0 = now();
    const book = hub.books.get(req.intent.instrumentId);
    if (!book || !book.valid || t0 - book.ts > this.policy.maxQuoteAgeMs) {
      this.transition(orderId, 'submitted', 'rejected', 'book stale/invalid at fill time');
      db.query('UPDATE orders SET reject_reason=? WHERE id=?').run('book stale at fill time', orderId);
      paperBus.emit('order', this.order(orderId));
      return;
    }
    const sell = req.intent.side === 'sell'; // a short entry sells into the bids
    const w = walkBook(sell ? book.bids : book.asks, qty);
    if (!w) { this.transition(orderId, 'submitted', 'cancelled', 'no liquidity'); return; }
    const mid = (book.bids[0].p + book.asks[0].p) / 2;
    const fee = w.avg * w.filled * PAPER_CONFIG.takerFee;
    const status: OrderStatus = w.filled >= qty * 0.999 ? 'filled' : 'partially_filled';
    const slip = ((sell ? req.intent.refPrice - w.avg : w.avg - req.intent.refPrice) / req.intent.refPrice) * 1e4; // positive = worse than ref
    const latency = t0 - req.intent.createdAt;
    this.latency.push(latency); if (this.latency.length > 500) this.latency.shift();
    db.transaction(() => {
      db.query('INSERT INTO fills (id, order_id, ts, price, qty, fee, liquidity, book_ts) VALUES (?,?,?,?,?,?,?,?)').run(uid('f'), orderId, t0, w.avg, w.filled, fee, 'taker', book.ts);
      db.query('UPDATE orders SET filled_qty=?, avg_price=?, fees=?, slippage_bps=?, latency_ms=? WHERE id=?').run(w.filled, w.avg, fee, slip, latency, orderId);
      this.transition(orderId, 'submitted', status, `${w.levels} levels, mid ${mid}`);
      this.openOrAdd(orderId, req, w.avg, w.filled, fee, t0);
    })();
    paperBus.emit('fill', { orderId, price: w.avg, qty: w.filled, fee });
    paperBus.emit('order', this.order(orderId));
    audit('paper-engine', 'entry_filled', { orderId, instrument: req.intent.instrumentId, qty: w.filled, price: w.avg });
  }

  /** Create the position on the first entry fill, or add to it (volume-weighted entry price). Call inside a transaction. */
  private openOrAdd(orderId: string, req: EntryRequest, price: number, qty: number, fee: number, ts: number): Position {
    const db = getDb();
    const existing = [...this.positions.values()].find((p) => p.entry_order_id === orderId);
    const short = req.intent.side === 'sell';
    this.cash += short ? price * qty - fee : -(price * qty + fee); // a short receives the sale proceeds
    if (existing) {
      existing.entry_price = (existing.entry_price * existing.qty + price * qty) / (existing.qty + qty);
      existing.qty += qty; existing.fees += fee;
      db.query('UPDATE positions SET qty=?, entry_price=?, fees=? WHERE id=?').run(existing.qty, existing.entry_price, existing.fees, existing.id);
      this.persistAccount();
      paperBus.emit('position', existing);
      return existing;
    }
    const pos: Position = {
      id: uid('p'), instrument: req.intent.instrumentId, asset: req.intent.asset, side: short ? 'short' : 'long', qty, entry_price: price, opened_at: ts,
      stop: req.intent.stop!, take_profit: req.intent.target!, time_stop_at: req.timeStopAt, strategy: req.intent.strategyId, agent: req.agent,
      fees: fee, status: 'open', mfe: 0, mae: 0, entry_order_id: orderId, meta: { candidateId: req.candidateId, rationale: req.rationale, invalidation: req.invalidation },
    };
    db.query(`INSERT INTO positions (id, instrument, asset, side, qty, entry_price, opened_at, stop, take_profit, time_stop_at, strategy, agent, fees, status, mode, entry_order_id, meta)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(pos.id, pos.instrument, pos.asset, pos.side, pos.qty, pos.entry_price, pos.opened_at, pos.stop, pos.take_profit, pos.time_stop_at, pos.strategy, pos.agent, fee, 'open', 'paper', orderId, j(pos.meta));
    db.query('UPDATE orders SET position_id=? WHERE id=?').run(pos.id, orderId);
    this.positions.set(pos.id, pos);
    this.persistAccount();
    paperBus.emit('position', pos);
    return pos;
  }

  /** Rest a take-profit limit for the whole position at its target (limit style only): a sell for a long, a buy for a short. */
  placeTarget(p: Position) {
    if ([...this.working.values()].some((w) => w.kind === 'target' && w.positionId === p.id)) return;
    const db = getDb();
    const side = p.side === 'short' ? 'buy' : 'sell';
    const orderId = uid('o');
    const attempt = (db.query("SELECT COUNT(*) AS n FROM orders WHERE position_id=? AND intent='exit'").get(p.id) as { n: number }).n + 1;
    db.query(`INSERT INTO orders (id, client_order_id, ts, instrument, side, type, qty, limit_price, status, mode, intent, strategy, agent, rationale, updated_at, position_id, ref_price)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(orderId, `tp-${p.id}-${attempt}`, now(), p.instrument, side, 'limit', p.qty, p.take_profit, 'new', 'paper', 'exit', p.strategy, 'A07-execution', 'resting take-profit', now(), p.id, p.take_profit);
    db.query('INSERT INTO order_events (order_id, ts, from_status, to_status, detail) VALUES (?,?,?,?,?)').run(orderId, now(), null, 'new', 'take-profit');
    this.transition(orderId, 'new', 'approved', 'risk-reducing exit');
    this.transition(orderId, 'approved', 'submitted', `limit ${side} @ ${p.take_profit}`);
    const w: WorkingOrder = { orderId, kind: 'target', instrument: p.instrument, side, price: p.take_profit, qty: p.qty, filled: 0,
      queueAhead: this.queueAt(p.instrument, side, p.take_profit), activeAt: now() + PAPER_CONFIG.latencyMs, expiresAt: null, positionId: p.id };
    this.working.set(orderId, w);
    this.transition(orderId, 'submitted', 'working', `resting; ${w.queueAhead === null ? 'queue unknown: fills only on trade-through or cross' : `queue ahead ${w.queueAhead}`}`);
    paperBus.emit('order', this.order(orderId));
  }

  /** Feed every live trade here. Fills resting orders per the conservative model at the top of this file. */
  onTrade(t: Trade) {
    if (!this.working.size) return;
    for (const w of [...this.working.values()]) {
      if (w.instrument !== t.instrumentId || t.ts < w.activeAt || !this.working.has(w.orderId)) continue;
      const rem = w.qty - w.filled;
      let fill = 0;
      const through = w.side === 'buy' ? t.price < w.price && !near(t.price, w.price) : t.price > w.price && !near(t.price, w.price);
      const againstUs = w.side === 'buy' ? t.side === 'sell' : t.side === 'buy';
      if (through) fill = rem;
      else if (near(t.price, w.price) && againstUs && w.queueAhead !== null) {
        const overflow = t.size - w.queueAhead;
        w.queueAhead = Math.max(0, w.queueAhead - t.size);
        if (overflow > 0) fill = Math.min(rem, overflow);
      }
      if (fill > 1e-12) this.passiveFill(w, fill, t.ts, through ? `trade-through ${t.price} (trade ${t.id})` : `queue filled by trade ${t.id}`);
    }
  }

  /** Book-driven checks for resting orders: displayed book crossing our price, and entry expiry. */
  private sweepWorking() {
    for (const w of [...this.working.values()]) {
      if (!this.working.has(w.orderId)) continue;
      if (w.expiresAt !== null && now() >= w.expiresAt) { this.cancelWorking(w, 'expired: limit entry TTL', true); continue; }
      if (now() < w.activeAt) continue;
      const b = hub.books.get(w.instrument);
      if (!b?.valid || now() - b.ts > this.policy.maxQuoteAgeMs) continue;
      const opp = w.side === 'buy' ? b.asks : b.bids;
      const crossing = opp.filter((l) => (w.side === 'buy' ? l.p <= w.price : l.p >= w.price)).reduce((a, l) => a + l.s, 0);
      if (crossing <= 0) { w.crossTaken = 0; continue; } // the cross is gone: size that crosses again later is new
      // Only size added since the last sweep can fill us: the part already taken is still on display, not new.
      // (Dec 16: an unchanged book filled a FARTCOIN entry 6118.77 four times in about a second.)
      const fresh = crossing - Math.min(w.crossTaken ?? 0, crossing);
      w.crossTaken = crossing;
      if (fresh > 1e-12) this.passiveFill(w, Math.min(w.qty - w.filled, fresh), now(), `displayed book crossed ${w.price}`);
    }
  }

  private passiveFill(w: WorkingOrder, qty: number, ts: number, detail: string) {
    const db = getDb();
    const fee = w.price * qty * PAPER_CONFIG.makerFee;
    let closed = false;
    db.transaction(() => {
      db.query('INSERT INTO fills (id, order_id, ts, price, qty, fee, liquidity, book_ts) VALUES (?,?,?,?,?,?,?,?)').run(uid('f'), w.orderId, ts, w.price, qty, fee, 'maker', null);
      w.filled += qty;
      const done = w.filled >= w.qty * 0.999;
      db.query('UPDATE orders SET filled_qty=?, avg_price=?, fees=COALESCE(fees,0)+? WHERE id=?').run(w.filled, w.price, fee, w.orderId);
      this.transition(w.orderId, 'working', done ? 'filled' : 'working', `${done ? 'filled' : 'partial fill'} ${+qty.toFixed(8)} @ ${w.price}: ${detail}`);
      if (done) this.working.delete(w.orderId);
      if (w.kind === 'entry') {
        const p = this.openOrAdd(w.orderId, w.req!, w.price, qty, fee, ts);
        w.positionId = p.id;
      } else {
        const p = this.positions.get(w.positionId!);
        if (p) closed = this.applyExitFill(p, w.orderId, w.price, qty, fee, 'target');
      }
    })();
    paperBus.emit('fill', { orderId: w.orderId, price: w.price, qty, fee });
    paperBus.emit('order', this.order(w.orderId));
    audit('paper-engine', w.kind === 'entry' ? 'limit_entry_fill' : 'take_profit_fill', { orderId: w.orderId, qty, price: w.price, closed });
    // A completed entry gets its resting take-profit.
    if (w.kind === 'entry' && !this.working.has(w.orderId) && w.positionId) {
      const p = this.positions.get(w.positionId);
      if (p) this.placeTarget(p);
    }
  }

  /** Cancel a resting order. An expired entry that partly filled keeps its position and gets a take-profit. */
  private cancelWorking(w: WorkingOrder, reason: string, placeTargetIfPartial = false) {
    if (!this.working.has(w.orderId)) return;
    this.working.delete(w.orderId);
    this.transition(w.orderId, 'working', w.filled > 0 ? 'partially_filled' : 'cancelled', `${reason}${w.filled > 0 ? `; ${w.filled} of ${w.qty} filled, remainder cancelled` : ''}`);
    paperBus.emit('order', this.order(w.orderId));
    if (placeTargetIfPartial && w.kind === 'entry' && w.positionId) {
      const p = this.positions.get(w.positionId);
      if (p) this.placeTarget(p);
    }
  }

  /**
   * Book an exit fill against a position: pro-rata entry fee, realized P&L, cash; closes the position when flat.
   * Call inside a transaction. Returns true if the position closed.
   */
  private applyExitFill(p: Position, orderId: string, price: number, qty: number, fee: number, reason: string): boolean {
    const db = getDb();
    const entryFeeShare = p.fees * Math.min(1, qty / p.qty); // p.fees = entry fee not yet allocated to an exit
    const short = p.side === 'short';
    const carry = this.accruedCarry(p, Math.min(qty, p.qty)); // funding or borrow on the part closed
    const pnl = (short ? p.entry_price - price : price - p.entry_price) * qty - fee - entryFeeShare - carry;
    this.cash += (short ? -(price * qty + fee) : price * qty - fee) - carry; // a short buys the coin back
    this.realized += pnl;
    const carryKey = EXEC.funding ? 'funding' : 'borrowFee';
    if (carry !== 0) p.meta = { ...(p.meta ?? {}), [carryKey]: (p.meta?.[carryKey] ?? 0) + carry };
    if (qty >= p.qty * 0.999) {
      const tot = db.query(`SELECT SUM(f.fee) AS fees, SUM(CASE WHEN o.intent='exit' THEN f.price*f.qty END) / SUM(CASE WHEN o.intent='exit' THEN f.qty END) AS exitAvg
        FROM fills f JOIN orders o ON o.id=f.order_id WHERE o.position_id=?`).get(p.id) as { fees: number; exitAvg: number };
      db.query(`UPDATE positions SET status='closed', closed_at=?, exit_price=?, realized_pnl=COALESCE(realized_pnl,0)+?, fees=?, exit_order_id=?, exit_reason=?, mfe=?, mae=?, meta=? WHERE id=?`)
        .run(now(), tot.exitAvg, pnl, tot.fees + (p.meta?.borrowFee ?? 0) + (p.meta?.funding ?? 0), orderId, reason, p.mfe, p.mae, j(p.meta ?? null), p.id);
      this.positions.delete(p.id);
      this.lastExitAt.set(p.instrument, now());
      for (const w of [...this.working.values()]) if (w.positionId === p.id) this.cancelWorking(w, `position closed (${reason})`);
      this.persistAccount();
      const fin = db.query('SELECT realized_pnl, exit_price, closed_at FROM positions WHERE id=?').get(p.id) as { realized_pnl: number; exit_price: number; closed_at: number } | null;
      const closedEvent = { ...p, status: 'closed', exit_reason: reason, exit_price: fin?.exit_price ?? price, realized_pnl: fin?.realized_pnl ?? pnl, closed_at: fin?.closed_at ?? now() };
      paperBus.emit('position', closedEvent as typeof p);
      audit('paper-engine', 'exit_filled', { positionId: p.id, reason, price, pnl });
      return true;
    }
    p.qty -= qty;
    p.fees -= entryFeeShare;
    db.query('UPDATE positions SET qty=?, fees=?, realized_pnl=COALESCE(realized_pnl,0)+?, meta=? WHERE id=?').run(p.qty, p.fees, pnl, j(p.meta ?? null), p.id);
    this.persistAccount();
    return false;
  }

  /** Continuous monitoring on every book update: resting orders, then stop / target / time stop for positions. */
  monitor() {
    this.sweepWorking();
    for (const p of [...this.positions.values()]) {
      if (this.exitsInFlight.has(p.id) || !this.positions.has(p.id)) continue;
      const book = hub.books.get(p.instrument);
      const short = p.side === 'short';
      const top = short ? book?.asks[0] : book?.bids[0]; // the price we would close at: bid for a long, ask for a short
      // An old book is skipped, as in sweepWorking() and exit(): after the Mac wakes, the last book from before it slept is
      // still marked valid for a few seconds, and the timer rule would lock in half of a gain that may be gone.
      if (!book?.valid || !top || now() - book.ts > this.policy.maxQuoteAgeMs) continue;
      const px = top.p;
      const move = ((short ? p.entry_price - px : px - p.entry_price) / p.entry_price);
      p.mfe = Math.max(p.mfe, move);
      p.mae = Math.min(p.mae, move);
      const restingTarget = [...this.working.values()].some((w) => w.kind === 'target' && w.positionId === p.id);
      const lockStop: number | undefined = p.meta?.lockStop ?? undefined;
      const stop = lockStop ?? p.stop;
      let reason: string | null = null;
      if (short ? px >= stop : px <= stop) reason = lockStop !== undefined ? 'profit_lock' : 'stop';
      else if ((short ? px <= p.take_profit : px >= p.take_profit) && !restingTarget) reason = 'target'; // a resting take-profit fills itself
      else if (now() >= p.time_stop_at && now() >= (p.meta?.timeCheckAt ?? 0)) reason = this.timeCheck(p, px, stop);
      if (reason) void this.exit(p.id, reason);
    }
  }

  /**
   * The hold time is up. Apply the time-exit rule (shared/timeexit.ts) now, then once per bar of the strategy's own
   * timeframe, the way the backtester and the shadow tracker apply it at each bar close: a flat or losing position exits;
   * a winner stays open with its stop ratcheted to lock in part of the gain (meta.lockStop; `stop` stays the initial
   * risk). Returns 'time_stop' to exit now, or null.
   */
  private timeCheck(p: Position, px: number, stop: number): string | null {
    const hold = Math.max(1, p.time_stop_at - p.opened_at);
    const v = afterTimeStop(TIME_EXIT, { short: p.side === 'short', entry: p.entry_price, stop, price: px, held: now() - p.opened_at, maxHold: hold,
      pad: TIME_EXIT.pad ?? ROUND_TRIP_COST });
    if (v.close) return 'time_stop';
    const first = p.meta?.lockStop == null && v.stop !== stop;
    p.meta = { ...(p.meta ?? {}), lockStop: v.stop !== stop ? v.stop : p.meta?.lockStop ?? null, timeCheckAt: now() + strategyBarMs(p.strategy) };
    getDb().query('UPDATE positions SET meta=? WHERE id=?').run(j(p.meta), p.id);
    if (first) {
      const gain = Math.abs(px - p.entry_price) * p.qty;
      log('info', 'paper', `${p.instrument} ${p.side}: hold time up while winning; kept open with stop moved to ${round(v.stop, 6)} (locks ~$${round(Math.abs(v.stop - p.entry_price) * p.qty, 2)} of $${round(gain, 2)})`);
      hub.pushIntel({ type: 'signal', severity: 'info', title: `${p.asset} ${p.side} kept open past its timer: profit locked`, assets: [p.asset], source: 'paper-engine', kind: 'computed',
        body: `In profit when its hold time ran out, so instead of closing it the stop moved to ${round(v.stop, 6)} to lock in part of the gain. It runs on until that stop, the take-profit, or ${TIME_EXIT.cap}x its hold time.` });
    }
    return null;
  }

  /** Market exit of the whole position. Cancels any resting orders for it first (entry remainder, take-profit). */
  async exit(positionId: string, reason: string): Promise<boolean> {
    const p = this.positions.get(positionId);
    if (!p || this.exitsInFlight.has(positionId)) return false;
    this.exitsInFlight.add(positionId);
    for (const w of [...this.working.values()]) if (w.positionId === p.id) this.cancelWorking(w, `superseded by ${reason} exit`);
    const db = getDb();
    const orderId = uid('o');
    // one client id per exit attempt: a stale-book rejection or a partial fill must not block the retry
    const attempt = (db.query("SELECT COUNT(*) AS n FROM orders WHERE position_id=? AND intent='exit'").get(p.id) as { n: number }).n + 1;
    const coid = `exit-${positionId}-${attempt}`;
    try {
      db.query(`INSERT INTO orders (id, client_order_id, ts, instrument, side, type, qty, status, mode, intent, strategy, agent, rationale, updated_at, position_id, ref_price)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(orderId, coid, now(), p.instrument, p.side === 'short' ? 'buy' : 'sell', 'market', p.qty, 'new', 'paper', 'exit', p.strategy, 'A07-execution', `exit: ${reason}`, now(), p.id, this.markPrice(p.instrument, p.side));
      db.query('INSERT INTO order_events (order_id, ts, from_status, to_status, detail) VALUES (?,?,?,?,?)').run(orderId, now(), null, 'new', reason);
      this.transition(orderId, 'new', 'approved', 'exits bypass entry limits but not data validity');
      this.transition(orderId, 'approved', 'submitted', '');
      await Bun.sleep(PAPER_CONFIG.latencyMs);
      const book = hub.books.get(p.instrument);
      if (!this.positions.has(p.id)) { this.transition(orderId, 'submitted', 'cancelled', 'position already closed'); return false; }
      if (!book?.valid || now() - book.ts > this.policy.maxQuoteAgeMs) {
        this.transition(orderId, 'submitted', 'rejected', 'book stale at exit; will retry on next valid book');
        hub.pushIntel({ type: 'risk', severity: 'warn', title: `Exit blocked for ${p.instrument}: stale book`, assets: [p.asset], source: 'paper-engine', kind: 'computed' });
        return false;
      }
      const w = walkBook(p.side === 'short' ? book.asks : book.bids, p.qty); // a short is closed by buying from the asks
      if (!w) { this.transition(orderId, 'submitted', 'cancelled', 'no liquidity to close'); return false; }
      const fee = w.avg * w.filled * PAPER_CONFIG.takerFee;
      let closed = false;
      db.transaction(() => {
        db.query('INSERT INTO fills (id, order_id, ts, price, qty, fee, liquidity, book_ts) VALUES (?,?,?,?,?,?,?,?)').run(uid('f'), orderId, now(), w.avg, w.filled, fee, 'taker', book.ts);
        db.query('UPDATE orders SET filled_qty=?, avg_price=?, fees=? WHERE id=?').run(w.filled, w.avg, fee, orderId);
        this.transition(orderId, 'submitted', w.filled >= p.qty * 0.999 ? 'filled' : 'partially_filled', reason);
        closed = this.applyExitFill(p, orderId, w.avg, w.filled, fee, reason);
      })();
      paperBus.emit('order', this.order(orderId));
      return closed;
    } catch (e) {
      log('error', 'paper', `exit ${positionId}: ${(e as Error).message}`);
      return false;
    } finally {
      // A rejected or partial market exit leaves the position open; the monitor retries on the next valid book.
      this.exitsInFlight.delete(positionId);
    }
  }

  order(id: string) { return getDb().query('SELECT * FROM orders WHERE id=?').get(id); }

  setKill(on: boolean, actor: string) {
    this.killed = on;
    setSetting('kill_switch', on);
    // The kill switch cancels resting ENTRY orders (new risk). Resting take-profits stay: they only reduce exposure.
    const cancelled = on ? [...this.working.values()].filter((w) => w.kind === 'entry') : [];
    for (const w of cancelled) this.cancelWorking(w, 'kill switch', true);
    audit(actor, on ? 'kill_switch_on' : 'kill_switch_off', { openPositions: this.positions.size, cancelledEntries: cancelled.length });
    hub.pushIntel({ type: 'risk', severity: 'critical', title: on ? 'KILL SWITCH ON: new orders blocked' : 'Kill switch released',
      body: on ? `${cancelled.length} resting entry order(s) cancelled; ${this.positions.size} open paper position(s) remain; flatten separately if desired.` : undefined, assets: [], source: actor, kind: 'observed' });
  }

  async flattenAll(actor: string) {
    audit(actor, 'flatten_all', { n: this.positions.size });
    for (const w of [...this.working.values()]) if (w.kind === 'entry' && !w.positionId) this.cancelWorking(w, 'flatten');
    const ids = [...this.positions.keys()];
    const results = await Promise.all(ids.map((id) => this.exit(id, 'operator_flatten')));
    return { requested: ids.length, closed: results.filter(Boolean).length };
  }

  updatePolicy(patch: Partial<RiskPolicy>, actor: string, note: string) {
    if (!note.trim()) throw new Error('a reason is required for every risk policy change (it is audited)');
    if (!Object.keys(patch).length) throw new Error('no policy fields to change');
    const next = { ...this.policy };
    for (const [k, v] of Object.entries(patch)) {
      if (!(k in DEFAULT_POLICY)) throw new Error(`unknown policy field ${k}`);
      if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) throw new Error(`invalid value for ${k}`);
      (next as any)[k] = v;
    }
    if (next.leverage > 1) throw new Error('leverage > 1 is not permitted in paper default policy');
    this.policyVersion += 1;
    getDb().query('INSERT INTO risk_policy (version, ts, policy, changed_by, note) VALUES (?,?,?,?,?)').run(this.policyVersion, now(), j(next), actor, note);
    audit(actor, 'risk_policy_update', { version: this.policyVersion, patch, note });
    this.policy = next;
    return { version: this.policyVersion, policy: next };
  }

  snapshotEquity() {
    const e = this.equity();
    this.peakEquity = Math.max(this.peakEquity, e.equity);
    getDb().query('INSERT OR REPLACE INTO equity_snapshots (ts, mode, equity, cash, unrealized, realized, exposure) VALUES (?,?,?,?,?,?,?)')
      .run(Math.floor(now() / 60_000) * 60_000, 'paper', e.equity, e.cash, e.unrealized, e.realized, e.exposure);
    // best / worst move so far, saved each minute: they were written only at close, so a restart reset them to 0
    const save = getDb().query('UPDATE positions SET mfe=?, mae=? WHERE id=?');
    for (const p of this.positions.values()) save.run(p.mfe, p.mae, p.id);
    this.persistAccount();
  }

  resetAccount(actor: string) {
    if (this.positions.size || this.working.size) throw new Error('close all positions and cancel resting orders before resetting the paper account');
    this.cash = PAPER_CONFIG.startingCash; this.realized = 0; this.peakEquity = PAPER_CONFIG.startingCash;
    this.persistAccount();
    audit(actor, 'paper_account_reset', {});
  }
}

export const paper = new PaperEngine();
export const isTerminal = (s: string) => (TERMINAL as string[]).includes(s);
export { primaryId, instrumentById };
