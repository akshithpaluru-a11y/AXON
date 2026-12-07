// Paper execution engine (live-market paper trading). Orders fill against the LIVE Coinbase L2 book after a
// simulated latency, walking levels for size; fees use a configured assumption. All state transitions are
// persisted; restarts recover positions and never blindly retry uncertain orders.
// LIVE TRADING IS NOT IMPLEMENTED IN THIS BUILD: there is no code path that sends orders to an exchange.
import type { Mode } from '../../shared/types';
import { getDb, audit, getSetting, setSetting, j, pj } from '../core/db';
import { Bus, log, now, uid, round } from '../core/util';
import { instrumentById, primaryId } from '../core/registry';
import { hub } from '../market/hub';
import { walkBook } from '../market/book';
import { DEFAULT_POLICY, evaluateRisk, type OrderIntent, type RiskDecision, type RiskPolicy } from './risk';

export const PAPER_CONFIG = {
  startingCash: 100_000,
  takerFee: Number(process.env.AXON_TAKER_FEE ?? 0.0025), // ASSUMPTION — set to your venue tier
  latencyMs: 250,
};

export type OrderStatus = 'new' | 'rejected' | 'approved' | 'submitted' | 'filled' | 'partially_filled' | 'cancelled';
const TERMINAL: OrderStatus[] = ['rejected', 'filled', 'partially_filled', 'cancelled'];
const ALLOWED: Record<OrderStatus, OrderStatus[]> = {
  new: ['approved', 'rejected', 'cancelled'], approved: ['submitted', 'cancelled'], submitted: ['filled', 'partially_filled', 'cancelled', 'rejected'],
  rejected: [], filled: [], partially_filled: [], cancelled: [],
};

export interface Position {
  id: string; instrument: string; asset: string; side: 'long'; qty: number; entry_price: number; opened_at: number;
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
}

export const paperBus = new Bus<{ order: any; fill: any; position: Position; risk: { decision: RiskDecision; intent: OrderIntent } }>();

class PaperEngine {
  cash = PAPER_CONFIG.startingCash;
  realized = 0;
  positions = new Map<string, Position>();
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
    for (const r of db.query("SELECT * FROM positions WHERE status='open' AND mode='paper'").all() as any[]) this.positions.set(r.id, { ...r, meta: pj(r.meta) });
    // Recovery: non-terminal orders from a previous process are not retried; they are cancelled with a reason.
    const stuck = db.query(`SELECT id, status FROM orders WHERE status NOT IN ('rejected','filled','partially_filled','cancelled')`).all() as any[];
    for (const o of stuck) this.transition(o.id, o.status, 'cancelled', 'restart_recovery: outcome unknown, not retried');
    return { positions: this.positions.size, recoveredOrders: stuck.length };
  }

  private persistAccount() { setSetting('paper_account', { cash: this.cash, realized: this.realized, peak: this.peakEquity }); }

  private transition(orderId: string, from: OrderStatus, to: OrderStatus, detail = '') {
    if (!ALLOWED[from]?.includes(to)) throw new Error(`illegal order transition ${from} -> ${to}`);
    const db = getDb();
    db.query('UPDATE orders SET status=?, updated_at=? WHERE id=? AND status=?').run(to, now(), orderId, from);
    db.query('INSERT INTO order_events (order_id, ts, from_status, to_status, detail) VALUES (?,?,?,?,?)').run(orderId, now(), from, to, detail);
  }

  markPrice(instrumentId: string): number | null {
    const b = hub.books.get(instrumentId);
    if (b?.valid && b.bids[0]) return b.bids[0].p; // longs marked at best bid (conservative)
    return hub.tickers.get(instrumentId)?.last ?? null;
  }

  equity() {
    let unreal = 0, exposure = 0;
    for (const p of this.positions.values()) {
      const m = this.markPrice(p.instrument) ?? p.entry_price;
      unreal += (m - p.entry_price) * p.qty;
      exposure += m * p.qty;
    }
    return { equity: this.cash + exposure, cash: this.cash, unrealized: unreal, exposure, realized: this.realized };
  }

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
    const { intent } = req;
    const db = getDb();
    const eq = this.equity();
    this.peakEquity = Math.max(this.peakEquity, eq.equity);
    const seen = new Set<string>((db.query('SELECT client_order_id FROM orders WHERE client_order_id=?').all(intent.clientOrderId) as any[]).map((r) => r.client_order_id));
    const ordersLastHour = (db.query('SELECT COUNT(*) AS n FROM orders WHERE ts>? AND intent=?').get(now() - 3600_000, 'entry') as any).n;
    const decision = evaluateRisk(intent, {
      now: now(), killed: this.killed, mode: this.mode, equity: eq.equity, peakEquity: this.peakEquity, dayStartEquity: this.dayStartEquity(eq.equity),
      positions: [...this.positions.values()].map((p) => ({ asset: p.asset, instrumentId: p.instrument, notional: (this.markPrice(p.instrument) ?? p.entry_price) * p.qty })),
      workingOrders: 0, ordersLastHour, seenClientOrderIds: seen, lastExitAt: this.lastExitAt, strategyApproved: req.strategyApproved,
      venueLive: hub.venueHealthy('coinbase'), book: hub.books.get(intent.instrumentId) ?? null, correlations: req.correlations, feeRate: PAPER_CONFIG.takerFee,
    }, this.policy);
    const decisionId = uid('rd');
    db.query('INSERT INTO risk_decisions (id, ts, client_order_id, approved, checks, policy_version, mode) VALUES (?,?,?,?,?,?,?)').run(decisionId, now(), intent.clientOrderId, decision.approved ? 1 : 0, j(decision.checks), this.policyVersion, this.mode);
    paperBus.emit('risk', { decision, intent });
    if (seen.size) return { orderId: '', decision }; // duplicate: nothing persisted twice
    const orderId = uid('o');
    db.query(`INSERT INTO orders (id, client_order_id, ts, instrument, side, type, qty, status, mode, intent, strategy, agent, confidence, rationale, evidence, invalidation, stop, take_profit, time_stop_at, updated_at, ref_price)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(orderId, intent.clientOrderId, now(), intent.instrumentId, 'buy', 'market', round(decision.qty), 'new', this.mode, 'entry',
      intent.strategyId, req.agent, req.confidence, req.rationale, j(req.evidence), req.invalidation, intent.stop ?? null, intent.target ?? null, req.timeStopAt, now(), intent.refPrice);
    db.query('INSERT INTO order_events (order_id, ts, from_status, to_status, detail) VALUES (?,?,?,?,?)').run(orderId, now(), null, 'new', `risk decision ${decisionId}`);
    if (!decision.approved) {
      const failed = decision.checks.filter((c) => !c.pass).map((c) => `${c.name}: ${c.detail}`).join('; ');
      this.transition(orderId, 'new', 'rejected', failed);
      db.query('UPDATE orders SET reject_reason=? WHERE id=?').run(failed, orderId);
      paperBus.emit('order', this.order(orderId));
      return { orderId, decision };
    }
    this.transition(orderId, 'new', 'approved', 'risk approved');
    this.transition(orderId, 'approved', 'submitted', `simulated latency ${PAPER_CONFIG.latencyMs}ms`);
    paperBus.emit('order', this.order(orderId));
    await Bun.sleep(PAPER_CONFIG.latencyMs);
    this.fillEntry(orderId, req, decision.qty);
    return { orderId, decision };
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
    const w = walkBook(book.asks, qty);
    if (!w) { this.transition(orderId, 'submitted', 'cancelled', 'no liquidity'); return; }
    const mid = (book.bids[0].p + book.asks[0].p) / 2;
    const fee = w.avg * w.filled * PAPER_CONFIG.takerFee;
    const status: OrderStatus = w.filled >= qty * 0.999 ? 'filled' : 'partially_filled';
    const slip = ((w.avg - (req.intent.refPrice)) / req.intent.refPrice) * 1e4;
    const latency = t0 - req.intent.createdAt;
    this.latency.push(latency); if (this.latency.length > 500) this.latency.shift();
    db.transaction(() => {
      db.query('INSERT INTO fills (id, order_id, ts, price, qty, fee, liquidity, book_ts) VALUES (?,?,?,?,?,?,?,?)').run(uid('f'), orderId, t0, w.avg, w.filled, fee, 'taker', book.ts);
      db.query('UPDATE orders SET filled_qty=?, avg_price=?, fees=?, slippage_bps=?, latency_ms=? WHERE id=?').run(w.filled, w.avg, fee, slip, latency, orderId);
      this.transition(orderId, 'submitted', status, `${w.levels} levels, mid ${mid}`);
      const pos: Position = {
        id: uid('p'), instrument: req.intent.instrumentId, asset: req.intent.asset, side: 'long', qty: w.filled, entry_price: w.avg, opened_at: t0,
        stop: req.intent.stop!, take_profit: req.intent.target!, time_stop_at: req.timeStopAt, strategy: req.intent.strategyId, agent: req.agent,
        fees: fee, status: 'open', mfe: 0, mae: 0, entry_order_id: orderId, meta: { candidateId: req.candidateId, rationale: req.rationale, invalidation: req.invalidation },
      };
      db.query(`INSERT INTO positions (id, instrument, asset, side, qty, entry_price, opened_at, stop, take_profit, time_stop_at, strategy, agent, fees, status, mode, entry_order_id, meta)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(pos.id, pos.instrument, pos.asset, 'long', pos.qty, pos.entry_price, pos.opened_at, pos.stop, pos.take_profit, pos.time_stop_at, pos.strategy, pos.agent, fee, 'open', 'paper', orderId, j(pos.meta));
      db.query('UPDATE orders SET position_id=? WHERE id=?').run(pos.id, orderId);
      this.cash -= w.avg * w.filled + fee;
      this.positions.set(pos.id, pos);
      this.persistAccount();
      paperBus.emit('position', pos);
    })();
    paperBus.emit('fill', { orderId, price: w.avg, qty: w.filled, fee });
    paperBus.emit('order', this.order(orderId));
    audit('paper-engine', 'entry_filled', { orderId, instrument: req.intent.instrumentId, qty: w.filled, price: w.avg });
  }

  /** Continuous position monitoring on every book update: stop, target, time stop. */
  monitor() {
    for (const p of this.positions.values()) {
      if (this.exitsInFlight.has(p.id)) continue;
      const book = hub.books.get(p.instrument);
      if (!book?.valid || !book.bids[0]) continue;
      const bid = book.bids[0].p;
      p.mfe = Math.max(p.mfe, (bid - p.entry_price) / p.entry_price);
      p.mae = Math.min(p.mae, (bid - p.entry_price) / p.entry_price);
      let reason: string | null = null;
      if (bid <= p.stop) reason = 'stop';
      else if (bid >= p.take_profit) reason = 'target';
      else if (now() >= p.time_stop_at) reason = 'time_stop';
      if (reason) void this.exit(p.id, reason);
    }
  }

  async exit(positionId: string, reason: string): Promise<boolean> {
    const p = this.positions.get(positionId);
    if (!p || this.exitsInFlight.has(positionId)) return false;
    this.exitsInFlight.add(positionId);
    const db = getDb();
    const orderId = uid('o');
    // one client id per exit attempt: a stale-book rejection or a partial fill must not block the retry
    const attempt = (db.query("SELECT COUNT(*) AS n FROM orders WHERE position_id=? AND intent='exit'").get(p.id) as { n: number }).n + 1;
    const coid = `exit-${positionId}-${attempt}`;
    try {
      db.query(`INSERT INTO orders (id, client_order_id, ts, instrument, side, type, qty, status, mode, intent, strategy, agent, rationale, updated_at, position_id, ref_price)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(orderId, coid, now(), p.instrument, 'sell', 'market', p.qty, 'new', 'paper', 'exit', p.strategy, 'A07-execution', `exit: ${reason}`, now(), p.id, this.markPrice(p.instrument));
      db.query('INSERT INTO order_events (order_id, ts, from_status, to_status, detail) VALUES (?,?,?,?,?)').run(orderId, now(), null, 'new', reason);
      this.transition(orderId, 'new', 'approved', 'exits bypass entry limits but not data validity');
      this.transition(orderId, 'approved', 'submitted', '');
      await Bun.sleep(PAPER_CONFIG.latencyMs);
      const book = hub.books.get(p.instrument);
      if (!book?.valid || now() - book.ts > this.policy.maxQuoteAgeMs) {
        this.transition(orderId, 'submitted', 'rejected', 'book stale at exit; will retry on next valid book');
        hub.pushIntel({ type: 'risk', severity: 'warn', title: `Exit blocked for ${p.instrument}: stale book`, assets: [p.asset], source: 'paper-engine', kind: 'computed' });
        return false;
      }
      const w = walkBook(book.bids, p.qty);
      if (!w) { this.transition(orderId, 'submitted', 'cancelled', 'no bid liquidity'); return false; }
      const fee = w.avg * w.filled * PAPER_CONFIG.takerFee;
      // p.fees is the entry fee not yet allocated to an exit; each exit chunk carries its pro-rata share
      const entryFeeShare = p.fees * Math.min(1, w.filled / p.qty);
      const pnl = (w.avg - p.entry_price) * w.filled - fee - entryFeeShare;
      db.transaction(() => {
        db.query('INSERT INTO fills (id, order_id, ts, price, qty, fee, liquidity, book_ts) VALUES (?,?,?,?,?,?,?,?)').run(uid('f'), orderId, now(), w.avg, w.filled, fee, 'taker', book.ts);
        db.query('UPDATE orders SET filled_qty=?, avg_price=?, fees=? WHERE id=?').run(w.filled, w.avg, fee, orderId);
        this.transition(orderId, 'submitted', w.filled >= p.qty * 0.999 ? 'filled' : 'partially_filled', reason);
        this.cash += w.avg * w.filled - fee;
        this.realized += pnl;
        if (w.filled >= p.qty * 0.999) {
          // totals over every exit chunk: realized P&L accumulates, fees and exit price come from all fills
          const tot = db.query(`SELECT SUM(f.fee) AS fees, SUM(CASE WHEN o.intent='exit' THEN f.price*f.qty END) / SUM(CASE WHEN o.intent='exit' THEN f.qty END) AS exitAvg
            FROM fills f JOIN orders o ON o.id=f.order_id WHERE o.position_id=?`).get(p.id) as { fees: number; exitAvg: number };
          db.query(`UPDATE positions SET status='closed', closed_at=?, exit_price=?, realized_pnl=COALESCE(realized_pnl,0)+?, fees=?, exit_order_id=?, exit_reason=?, mfe=?, mae=? WHERE id=?`)
            .run(now(), tot.exitAvg, pnl, tot.fees, orderId, reason, p.mfe, p.mae, p.id);
          this.positions.delete(p.id);
          this.lastExitAt.set(p.instrument, now());
          paperBus.emit('position', { ...p, status: 'closed', exit_reason: reason });
        } else {
          p.qty -= w.filled;
          p.fees -= entryFeeShare;
          db.query('UPDATE positions SET qty=?, fees=?, realized_pnl=COALESCE(realized_pnl,0)+? WHERE id=?').run(p.qty, p.fees, pnl, p.id);
        }
        this.persistAccount();
      })();
      audit('paper-engine', 'exit_filled', { positionId, reason, price: w.avg, pnl });
      paperBus.emit('order', this.order(orderId));
      return true;
    } catch (e) {
      log('error', 'paper', `exit ${positionId}: ${(e as Error).message}`);
      return false;
    } finally {
      this.exitsInFlight.delete(positionId);
    }
  }

  order(id: string) { return getDb().query('SELECT * FROM orders WHERE id=?').get(id); }

  setKill(on: boolean, actor: string) {
    this.killed = on;
    setSetting('kill_switch', on);
    audit(actor, on ? 'kill_switch_on' : 'kill_switch_off', { openPositions: this.positions.size });
    // No resting orders exist in this paper engine (market orders only), so nothing remains to cancel.
    hub.pushIntel({ type: 'risk', severity: 'critical', title: on ? 'KILL SWITCH ENGAGED — new orders blocked' : 'Kill switch released', body: on ? `${this.positions.size} open paper position(s) remain; flatten separately if desired.` : undefined, assets: [], source: actor, kind: 'observed' });
  }

  async flattenAll(actor: string) {
    audit(actor, 'flatten_all', { n: this.positions.size });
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
    this.persistAccount();
  }

  resetAccount(actor: string) {
    if (this.positions.size) throw new Error('close all positions before resetting the paper account');
    this.cash = PAPER_CONFIG.startingCash; this.realized = 0; this.peakEquity = PAPER_CONFIG.startingCash;
    this.persistAccount();
    audit(actor, 'paper_account_reset', {});
  }
}

export const paper = new PaperEngine();
export const isTerminal = (s: string) => (TERMINAL as string[]).includes(s);
export { primaryId, instrumentById };
