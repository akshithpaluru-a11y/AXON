// Alpaca paper mirror. AXON's own paper engine stays the source of truth: it decides every entry and exit. The
// mirror copies those decisions to an Alpaca PAPER account so the same decisions get a second, independent fill
// from a real broker's paper system, and the two can be compared trade by trade.
//
// Rules (see docs/AXON_RISK_POLICY.md, "Alpaca paper mirror"):
//  - entries: same qty (rounded down to Alpaca's increment). Limit style rests at min(AXON's limit, Alpaca's best
//    bid), so it is passive on Alpaca too, and is cancelled when AXON's entry is cancelled or expires, or after the
//    same TTL. Market style sends a market order.
//  - take-profit: while AXON has a resting take-profit, Alpaca rests a limit sell at the same target for what the
//    Alpaca position actually holds (crypto fees are taken in the coin received).
//  - when AXON's position closes for any reason, or AXON holds nothing in that coin, the mirror cancels its open
//    orders there and sells what it bought at market.
//  - it only ever touches coins it opened itself, never sells more than it bought, and skips (with a recorded
//    reason) any coin the account already held from outside AXON.
//  - on startup it cancels open orders it placed (client id "axon-…") and flattens coins it opened that AXON no
//    longer holds. It never touches other orders or positions.
//  - a start that fails for a passing reason (network down, Alpaca 5xx) is tried again, waiting 30 s and doubling up
//    to 10 min. Bad keys (401, or 403 on a read) and a non-paper account are final: it stays off until restarted.
import { getDb, audit, OPEN_BROKER_ROWS } from '../core/db';
import { log, now, uid } from '../core/util';
import { paper, paperBus } from '../trading/paper';
import { entryTtlMs } from '../trading/strategies';
import {
  AlpacaClient, AlpacaError, PAPER_BASE, MIN_NOTIONAL_USD, alpacaConfigFromEnv, flatSymbol, slashSymbol, floorTo, ceilTo, fmtTo,
  type AlpacaAccount, type AlpacaOrder, type FetchLike,
} from './alpaca';
export { floorTo, ceilTo, fmtTo };

export const BROKER = 'alpaca-paper';
/** Alpaca charges its own crypto fee (0.25% taker at the base tier), deducted in the coin on buys; it does not change
 *  with the venue AXON's paper account models (exec-config.ts). */
const ALPACA_TAKER_FEE = 0.0025;
export const TERMINAL = new Set(['filled', 'canceled', 'expired', 'rejected', 'replaced', 'done_for_day', 'skipped', 'error']);
export type MirrorState = 'off' | 'no_keys' | 'refused' | 'connecting' | 'ready' | 'error';
interface Rules { tradable: boolean; minQty: number; qtyInc: number; pxInc: number }
interface Row {
  id: string; ts: number; cycle_id: string; role: 'entry' | 'target' | 'exit'; axon_order_id: string | null; position_id: string | null;
  client_order_id: string | null; broker_order_id: string | null; symbol: string; side: 'buy' | 'sell'; type: string; qty: number;
  limit_price: number | null; status: string; filled_qty: number; filled_avg_price: number | null; error: string | null; expires_at: number | null;
}
interface SymRow { symbol: string; instrument: string; state: 'active' | 'flat'; cycle_id: string; since: number; note: string | null }

/** Coinbase USD spot instrument → Alpaca crypto symbol ("coinbase:BTC-USD" → "BTC/USD"). */
export const alpacaSymbolFor = (instrumentId: string): string | null => {
  const m = /^coinbase:([A-Z0-9]+)-USD$/.exec(instrumentId);
  return m ? `${m[1]}/USD` : null;
};
const RETRY_MS = 30_000, RETRY_MAX_MS = 10 * 60_000;
/** Bad keys or a refused account: trying again cannot help. verify() throws status 0 for a non-paper account. A 403 on
 *  an order is Alpaca refusing that one order, not the keys, so only a refused read counts (as in noteError). */
const permanent = (e: unknown) => e instanceof AlpacaError && (e.status === 0 || e.status === 401 || (e.status === 403 && e.method === 'GET'));
const waitText = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);
const near = (a: number, b: number) => Math.abs(a - b) <= 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));
const num = (s: string | null | undefined) => (s === null || s === undefined || s === '' ? null : Number(s));
const maskAcct = (n?: string) => (n ? `${n.slice(0, 2)}…${n.slice(-4)}` : '');

export class AlpacaMirror {
  state: MirrorState = 'off';
  reason = '';
  lastError: { ts: number; msg: string } | null = null;
  account: AlpacaAccount | null = null;
  accountAt = 0;
  readonly assets = new Map<string, Rules>();
  private q: Promise<void> = Promise.resolve();
  private unsubs: (() => void)[] = [];
  private timer: ReturnType<typeof setInterval> | null = null;
  private tickQueued = false;
  private ticks = 0;
  private starting: Promise<void> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryWait = 0;
  /** bumped by stop(), so a start still in flight knows it was called off */
  private runs = 0;

  constructor(private client: AlpacaClient | null, private opts: { pollMs?: number; autoPoll?: boolean; retryMs?: number; retryMaxMs?: number } = {}) {}

  static fromEnv(env: Record<string, string | undefined> = process.env, fetcher?: FetchLike, opts?: { pollMs?: number; autoPoll?: boolean; retryMs?: number; retryMaxMs?: number }) {
    const cfg = alpacaConfigFromEnv(env);
    if (!cfg.ok) { const m = new AlpacaMirror(null, opts); m.state = cfg.state; m.reason = cfg.reason; return m; }
    const m = new AlpacaMirror(new AlpacaClient(cfg.keyId, cfg.secret, fetcher), opts);
    m.state = 'connecting'; m.reason = 'keys found; connects when AXON finishes starting';
    return m;
  }

  /** called each time a start succeeds, a retried one included (boot shows it on its status line) */
  onReady: (() => void) | null = null;

  get configured() { return this.client !== null; }

  /** Verify the paper account, load crypto trading rules, clean up after a previous process, then follow AXON. */
  async start() {
    if (!this.client) return;
    // One attempt at a time: a retry firing while another start is under way joins it instead of running twice.
    this.starting ??= this.connect().finally(() => { this.starting = null; });
    return this.starting;
  }

  private async connect() {
    if (this.state === 'ready' || this.unsubs.length || this.timer) return; // already following AXON: never subscribe twice
    this.clearRetry();
    const run = this.runs;
    this.state = 'connecting';
    try {
      const account = await this.client!.verify(); // throws for anything but a paper account: nothing below runs then
      this.account = account;
      this.accountAt = now();
      for (const a of await this.client!.cryptoAssets()) {
        this.assets.set(slashSymbol(a.symbol), { tradable: a.tradable && a.status === 'active', minQty: Number(a.min_order_size ?? 0), qtyInc: Number(a.min_trade_increment ?? 0), pxInc: Number(a.price_increment ?? 0) });
      }
      await this.recover();
      if (run !== this.runs) return; // stopped meanwhile: bad keys found during recovery, or shut down
      this.state = 'ready';
      this.retryWait = 0;
      this.reason = `paper account ${maskAcct(account.account_number)}; mirroring AXON paper decisions`;
      this.unsubs.push(
        paperBus.on('order', (o: any) => this.onOrder(o)),
        paperBus.on('position', (p) => this.onPosition(p)),
      );
      if (this.opts.autoPoll !== false) this.timer = setInterval(() => { if (!this.tickQueued) void this.tick(); }, this.opts.pollMs ?? 2000);
      log('info', 'alpaca', this.reason);
      this.onReady?.();
    } catch (e) {
      this.state = 'error';
      this.reason = (e as Error).message;
      this.noteError(e);
      // Before, one failed start (a network blip at boot) left the mirror off until the next restart.
      if (run === this.runs && !permanent(e)) this.retryLater();
    }
  }

  /** Try a failed start again later, waiting twice as long each time up to 10 min. */
  private retryLater() {
    const first = this.opts.retryMs ?? RETRY_MS, max = this.opts.retryMaxMs ?? RETRY_MAX_MS;
    this.retryWait = this.retryWait ? Math.min(this.retryWait * 2, max) : first;
    this.reason = `${this.reason}; trying again in ${waitText(this.retryWait)}`;
    log('info', 'alpaca', `could not connect; trying again in ${waitText(this.retryWait)}`);
    this.retryTimer = setTimeout(() => { this.retryTimer = null; void this.start(); }, this.retryWait);
  }
  private clearRetry() { if (this.retryTimer) clearTimeout(this.retryTimer); this.retryTimer = null; }

  stop() {
    this.runs++;
    this.clearRetry();
    for (const u of this.unsubs) u();
    this.unsubs = [];
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Resolves once every queued mirror action has run. */
  async idle() { let p: Promise<void>; do { p = this.q; await p; } while (p !== this.q); }

  private enqueue(fn: () => Promise<void>) {
    this.q = this.q.then(() => (this.state === 'ready' ? fn() : undefined)).catch((e) => this.noteError(e));
    return this.q;
  }

  private noteError(e: unknown) {
    const msg = (e as Error)?.message ?? String(e);
    this.lastError = { ts: now(), msg };
    log('warn', 'alpaca', msg);
    // Bad or revoked keys: stop acting rather than retrying every two seconds. Alpaca also uses 403 to refuse a single
    // order (minimum order value, buying power), which must not shut the mirror down, so only a refused READ counts.
    if (e instanceof AlpacaError && (e.status === 401 || (e.status === 403 && e.method === 'GET'))) { this.state = 'error'; this.reason = msg; this.stop(); }
  }

  // ---------- events from AXON's paper engine ----------
  private onOrder(o: any) {
    if (!o?.instrument) return;
    if (o.intent === 'entry' && (o.status === 'working' || o.status === 'submitted')) void this.enqueue(() => this.mirrorEntry(o.id));
    const sym = alpacaSymbolFor(o.instrument);
    if (sym) void this.enqueue(() => this.reconcile(sym));
  }

  private onPosition(p: { id: string; instrument: string; entry_order_id: string; status: string }) {
    const sym = alpacaSymbolFor(p.instrument);
    if (!sym) return;
    void this.enqueue(async () => {
      if (p.status === 'open') getDb().query("UPDATE broker_orders SET position_id=? WHERE axon_order_id=? AND role='entry'").run(p.id, p.entry_order_id);
      await this.reconcile(sym);
    });
  }

  /** Poll open mirrored orders; expire entries after the TTL; reconcile anything that changed. */
  tick() {
    this.tickQueued = true;
    return this.enqueue(async () => {
      this.tickQueued = false;
      this.ticks++;
      const changed = new Set<string>();
      for (const r of this.openRows()) {
        if (r.role === 'entry' && r.expires_at !== null && now() >= r.expires_at && r.broker_order_id) {
          await this.client!.cancelOrder(r.broker_order_id);
          changed.add(r.symbol);
        }
        if (await this.refreshRow(r)) changed.add(r.symbol);
      }
      // AXON's own events reconcile immediately; the poll covers Alpaca-side changes, plus a sweep every ~30 s.
      for (const s of this.activeSymbols()) if (changed.has(s.symbol) || this.ticks % 15 === 0) await this.reconcile(s.symbol);
      if (now() - this.accountAt > 30_000) { this.account = await this.client!.account(); this.accountAt = now(); }
    }).finally(() => { this.tickQueued = false; });
  }

  // ---------- AXON state ----------
  private axonPosition(inst: string) { return [...paper.positions.values()].find((p) => p.instrument === inst) ?? null; }
  private axonRestingEntry(inst: string) { return [...paper.working.values()].find((w) => w.kind === 'entry' && w.instrument === inst && !w.positionId) ?? null; }
  private axonTarget(positionId: string) { return [...paper.working.values()].find((w) => w.kind === 'target' && w.positionId === positionId) ?? null; }

  // ---------- local records ----------
  private openRows(symbol?: string): Row[] {
    // SQL pre-filters to non-terminal rows through the broker_orders_open partial index, so the 2 s poll costs the same with
    // 10 rows of history or 30,000; the JS filter stays the definition of "open" (a test checks both lists match).
    const rows = getDb().query(`SELECT * FROM broker_orders WHERE broker=? AND ${OPEN_BROKER_ROWS} ${symbol ? 'AND symbol=?' : ''} ORDER BY ts`).all(...(symbol ? [BROKER, symbol] : [BROKER])) as Row[];
    return rows.filter((r) => !TERMINAL.has(r.status));
  }
  private symbolRow(symbol: string) { return getDb().query('SELECT * FROM broker_symbols WHERE broker=? AND symbol=?').get(BROKER, symbol) as SymRow | null; }
  activeSymbols() { return getDb().query("SELECT * FROM broker_symbols WHERE broker=? AND state='active'").all(BROKER) as SymRow[]; }
  private setSymbol(symbol: string, patch: Partial<SymRow>) {
    const cur = this.symbolRow(symbol);
    const next = { instrument: '', state: 'flat', cycle_id: '', since: now(), note: null, ...cur, ...patch } as SymRow;
    getDb().query('INSERT OR REPLACE INTO broker_symbols (broker, symbol, instrument, state, cycle_id, since, note, updated_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(BROKER, symbol, next.instrument, next.state, next.cycle_id, next.since, next.note, now());
  }
  private insertRow(r: Partial<Row> & Pick<Row, 'cycle_id' | 'role' | 'symbol' | 'side' | 'type' | 'qty' | 'status'>): Row {
    const row: Row = { id: uid('bo'), ts: now(), axon_order_id: null, position_id: null, client_order_id: null, broker_order_id: null, limit_price: null,
      filled_qty: 0, filled_avg_price: null, error: null, expires_at: null, ...r };
    getDb().query(`INSERT INTO broker_orders (id, ts, broker, cycle_id, role, axon_order_id, position_id, client_order_id, broker_order_id, symbol, side, type, qty,
      limit_price, status, filled_qty, filled_avg_price, error, expires_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(row.id, row.ts, BROKER, row.cycle_id, row.role, row.axon_order_id, row.position_id, row.client_order_id, row.broker_order_id, row.symbol, row.side,
        row.type, row.qty, row.limit_price, row.status, row.filled_qty, row.filled_avg_price, row.error, row.expires_at, now());
    return row;
  }
  private applyOrder(rowId: string, o: AlpacaOrder) {
    getDb().query('UPDATE broker_orders SET broker_order_id=?, status=?, filled_qty=?, filled_avg_price=?, updated_at=? WHERE id=?')
      .run(o.id, o.status, num(o.filled_qty) ?? 0, num(o.filled_avg_price), now(), rowId);
  }
  /** Re-read one order from Alpaca. Returns true if its status or fill changed. */
  private async refreshRow(r: Row): Promise<boolean> {
    let o: AlpacaOrder | null = null;
    if (r.broker_order_id) o = await this.client!.getOrder(r.broker_order_id);
    else if (r.status === 'unknown' || r.status === 'pending') {
      // A send that timed out, or a process that stopped mid-request: look the order up by its client id.
      if (!r.client_order_id) { this.setStatus(r.id, 'error', 'outcome unknown: the process stopped mid-request'); return true; }
      try { o = await this.client!.orderByClientId(r.client_order_id); } catch (e) {
        if (e instanceof AlpacaError && e.status === 404) { this.setStatus(r.id, 'error', 'submit timed out and the order never reached Alpaca'); return true; }
        throw e;
      }
    }
    if (!o) return false;
    const changed = o.status !== r.status || (num(o.filled_qty) ?? 0) !== r.filled_qty;
    this.applyOrder(r.id, o);
    return changed;
  }
  private setStatus(id: string, status: string, error: string | null = null) {
    getDb().query('UPDATE broker_orders SET status=?, error=COALESCE(?, error), updated_at=? WHERE id=?').run(status, error, now(), id);
  }

  /** What the cycle has bought minus what it has sold, so the mirror never sells more than it bought. */
  private boughtNet(cycleId: string) {
    const r = getDb().query("SELECT SUM(CASE WHEN side='buy' THEN filled_qty ELSE -filled_qty END) AS n FROM broker_orders WHERE cycle_id=?").get(cycleId) as { n: number | null };
    return Math.max(0, r.n ?? 0);
  }
  private async held(symbol: string) {
    const p = (await this.client!.positions()).find((x) => flatSymbol(x.symbol) === flatSymbol(symbol));
    return p ? Number(p.qty) : 0;
  }

  private async send(row: Row, body: Parameters<AlpacaClient['submitOrder']>[0]) {
    try {
      this.applyOrder(row.id, await this.client!.submitOrder(body));
      return true;
    } catch (e) {
      // A definite refusal from Alpaca is final. A timeout may or may not have reached Alpaca: keep the row as
      // "unknown" and let the poll find it by its client id.
      if (e instanceof AlpacaError && e.status >= 400) this.setStatus(row.id, 'rejected', (e as Error).message);
      else this.setStatus(row.id, 'unknown', (e as Error).message);
      this.noteError(e);
      return false;
    }
  }

  // ---------- actions ----------
  private async mirrorEntry(axonOrderId: string) {
    const db = getDb();
    if (db.query("SELECT 1 FROM broker_orders WHERE axon_order_id=? AND role='entry'").get(axonOrderId)) return;
    const o = paper.order(axonOrderId) as any;
    if (!o) return;
    const symbol = alpacaSymbolFor(o.instrument);
    const cycle = uid('cy');
    const base = { cycle_id: cycle, role: 'entry' as const, axon_order_id: axonOrderId, symbol: symbol ?? o.instrument, side: (o.side === 'sell' ? 'sell' : 'buy') as 'buy' | 'sell', type: o.type, qty: o.qty, limit_price: o.limit_price };
    const skip = (reason: string) => { this.insertRow({ ...base, status: 'skipped', error: reason }); log('info', 'alpaca', `entry ${axonOrderId} not mirrored: ${reason}`); };
    if (o.side === 'sell') return skip('Alpaca crypto cannot be shorted: this short runs in the AXON paper engine only');
    if (!symbol) return skip('no Alpaca symbol for this instrument');
    const rules = this.assets.get(symbol);
    if (!rules?.tradable) return skip(`${symbol} is not tradable on Alpaca`);
    if ((o.status === 'cancelled' || o.status === 'rejected') && !(o.filled_qty > 0)) return skip('AXON cancelled the entry before it could be mirrored');
    if (this.symbolRow(symbol)?.state === 'active') return skip(`the previous AXON trade in ${symbol} is not yet closed on Alpaca`);
    const held = await this.held(symbol);
    if (held > 0 && held >= rules.minQty) return skip(`the account already holds ${held} ${symbol} from outside AXON; the mirror never mixes with other positions`);
    const qty = floorTo(o.qty, rules.qtyInc);
    if (qty <= 0 || qty < rules.minQty) return skip(`qty ${qty} is below Alpaca's minimum ${rules.minQty}`);
    const quote = await this.client!.latestQuote(symbol);
    let price: number | undefined;
    if (o.type === 'limit') {
      if (!quote?.bp) return skip('no Alpaca quote for a passive price');
      price = floorTo(Math.min(o.limit_price, quote.bp), rules.pxInc);
    }
    this.account = await this.client!.account();
    this.accountAt = now();
    const buyingPower = Number(this.account.non_marginable_buying_power ?? this.account.cash);
    const notional = qty * (price ?? quote?.ap ?? o.ref_price);
    if (notional < MIN_NOTIONAL_USD) return skip(`order value $${notional.toFixed(2)} is below Alpaca's $${MIN_NOTIONAL_USD} minimum`);
    const need = notional * (1 + ALPACA_TAKER_FEE);
    if (!(need <= buyingPower)) return skip(`needs $${need.toFixed(2)}; Alpaca paper buying power is $${buyingPower.toFixed(2)}`);
    // Claim the coin before sending, so a crash mid-send still leaves it marked as the mirror's.
    this.setSymbol(symbol, { instrument: o.instrument, state: 'active', cycle_id: cycle, since: now(), note: null });
    const clientId = `axon-e-${uid()}`;
    const row = this.insertRow({ ...base, qty, limit_price: price ?? null, status: 'pending', client_order_id: clientId,
      expires_at: o.type === 'limit' ? now() + entryTtlMs(o.strategy, paper.policy.limitEntryTtlMs) : null });
    const ok = await this.send(row, { symbol, qty: fmtTo(qty, rules.qtyInc), side: 'buy', type: o.type === 'limit' ? 'limit' : 'market', time_in_force: 'gtc',
      ...(price !== undefined ? { limit_price: fmtTo(price, rules.pxInc) } : {}), client_order_id: clientId });
    if (!ok && this.openRows(symbol).length === 0) this.setSymbol(symbol, { state: 'flat', note: 'entry refused by Alpaca' });
    audit('alpaca-mirror', 'entry_mirrored', { axonOrderId, symbol, qty, price: price ?? 'market', ok });
  }

  /** Bring the Alpaca side of one coin in line with what AXON holds there. Idempotent. */
  async reconcile(symbol: string): Promise<void> {
    const s = this.symbolRow(symbol);
    if (!s || s.state !== 'active') return;
    for (const r of this.openRows(symbol)) await this.refreshRow(r);
    const pos = this.axonPosition(s.instrument);
    if (!pos && !this.axonRestingEntry(s.instrument)) return this.goFlat(s);
    if (!pos) return; // AXON's entry is still resting; so is ours
    const tp = this.axonTarget(pos.id);
    const open = this.openRows(symbol);
    const ours = open.find((r) => r.role === 'target');
    if (!tp) { if (ours?.broker_order_id) { await this.client!.cancelOrder(ours.broker_order_id); await this.refreshRow(ours); } return; }
    const rules = this.assets.get(symbol)!;
    // what the position holds now (a partly filled take-profit has already reduced it), capped at what the mirror bought
    const want = floorTo(Math.min(await this.held(symbol), this.boughtNet(s.cycle_id)), rules.qtyInc);
    const price = ceilTo(tp.price, rules.pxInc);
    if (ours && near(ours.qty - ours.filled_qty, want) && near(ours.limit_price ?? 0, price)) return;
    if (ours) {
      if (ours.broker_order_id) await this.client!.cancelOrder(ours.broker_order_id);
      await this.refreshRow(ours);
      if (this.openRows(symbol).some((r) => r.id === ours.id)) return; // cancel still pending; the next poll retries
      return this.reconcile(symbol);
    }
    if (want <= 0 || want < rules.minQty || want * price < MIN_NOTIONAL_USD) return; // AXON's exit will close it at market
    const clientId = `axon-t-${uid()}`;
    const row = this.insertRow({ cycle_id: s.cycle_id, role: 'target', axon_order_id: tp.orderId, position_id: pos.id, symbol, side: 'sell', type: 'limit',
      qty: want, limit_price: price, status: 'pending', client_order_id: clientId });
    await this.send(row, { symbol, qty: fmtTo(want, rules.qtyInc), side: 'sell', type: 'limit', time_in_force: 'gtc', limit_price: fmtTo(price, rules.pxInc), client_order_id: clientId });
  }

  /** AXON holds nothing in this coin: cancel the mirror's orders there and sell what the mirror bought. */
  private async goFlat(s: SymRow) {
    const open = this.openRows(s.symbol);
    for (const r of open) if (r.role !== 'exit' && r.broker_order_id) await this.client!.cancelOrder(r.broker_order_id);
    for (const r of open) await this.refreshRow(r);
    if (this.openRows(s.symbol).length) return; // a cancel or an exit is still in flight; the next poll retries
    const rules = this.assets.get(s.symbol);
    const held = await this.held(s.symbol);
    const bought = this.boughtNet(s.cycle_id);
    const sellable = Math.min(held, bought);
    const positionId = (getDb().query("SELECT position_id FROM broker_orders WHERE cycle_id=? AND role='entry'").get(s.cycle_id) as any)?.position_id ?? null;
    const entryAvg = (getDb().query("SELECT SUM(filled_qty*filled_avg_price)/SUM(filled_qty) AS p FROM broker_orders WHERE cycle_id=? AND side='buy' AND filled_qty>0").get(s.cycle_id) as any)?.p ?? 0;
    const sellableValue = sellable * entryAvg; // approximate: below Alpaca's $10 minimum it cannot be sold, so it is left as dust
    if (sellable > 0 && sellable >= (rules?.minQty ?? 0) && sellableValue >= MIN_NOTIONAL_USD) {
      const row = this.insertRow({ cycle_id: s.cycle_id, role: 'exit', position_id: positionId, symbol: s.symbol, side: 'sell', type: 'market', qty: sellable, status: 'pending' });
      if (held <= bought + 1e-12) {
        // Normal case: everything in this coin is the mirror's. Close the whole position (no fee dust left behind).
        try { this.applyOrder(row.id, await this.client!.closePosition(s.symbol)); } catch (e) {
          this.setStatus(row.id, e instanceof AlpacaError && e.status >= 400 ? 'rejected' : 'error', (e as Error).message);
          throw e;
        }
      } else {
        // Someone else added to this coin meanwhile: sell only what the mirror bought, never more.
        const qty = floorTo(bought * (1 - ALPACA_TAKER_FEE), rules?.qtyInc ?? 0);
        const clientId = `axon-x-${uid()}`;
        getDb().query('UPDATE broker_orders SET qty=?, client_order_id=? WHERE id=?').run(qty, clientId, row.id);
        await this.send({ ...row, qty }, { symbol: s.symbol, qty: fmtTo(qty, rules?.qtyInc ?? 0), side: 'sell', type: 'market', time_in_force: 'gtc', client_order_id: clientId });
      }
      audit('alpaca-mirror', 'flatten', { symbol: s.symbol, held, bought });
      return;
    }
    this.setSymbol(s.symbol, { state: 'flat', note: held > 0 ? `${held} left over: below Alpaca's minimum order (size or $${MIN_NOTIONAL_USD} value), so it cannot be sold` : null });
  }

  /** After a restart: cancel the mirror's own open orders, refresh its records, and reconcile every coin it opened. */
  private async recover() {
    for (const o of await this.client!.openOrders()) if (o.client_order_id?.startsWith('axon-')) await this.client!.cancelOrder(o.id);
    for (const r of this.openRows()) { try { await this.refreshRow(r); } catch (e) { this.noteError(e); } }
    // One coin's timeout must not abort the whole start: note it and go on; the poll's sweep reconciles it again.
    for (const s of this.activeSymbols()) {
      try { await this.reconcile(s.symbol); } catch (e) { this.noteError(e); }
      if (this.state === 'error') return; // bad keys: noteError has stopped the mirror
    }
  }

  // ---------- read side ----------
  status() {
    const a = this.account;
    return {
      broker: 'alpaca', mode: 'paper', endpoint: PAPER_BASE, state: this.state, connected: this.state === 'ready', reason: this.reason, lastError: this.lastError,
      account: a ? { number: maskAcct(a.account_number), status: a.status, cryptoStatus: a.crypto_status ?? null, equity: Number(a.equity), cash: Number(a.cash),
        buyingPower: Number(a.non_marginable_buying_power ?? a.buying_power), asOf: this.accountAt } : null,
      activeSymbols: this.configured && this.state !== 'off' ? safeActive() : [],
    };
  }
}

function safeActive() { try { return getDb().query("SELECT symbol, instrument, since, note FROM broker_symbols WHERE broker=? AND state='active'").all(BROKER); } catch { return []; } }

export function recentBrokerOrders(limit = 50) {
  return getDb().query('SELECT * FROM broker_orders WHERE broker=? ORDER BY ts DESC LIMIT ?').all(BROKER, limit);
}

/**
 * One row per AXON entry decision: what AXON's simulator did and what Alpaca's paper account did with it.
 * Gross P&L is price-only (before fees) for both, so the two fill models can be compared directly: (average exit −
 * average entry) × quantity bought. Alpaca takes buy-side crypto fees in the coin, so it sells slightly less than it
 * bought; that shortfall is a fee and is left out here, as AXON's fees are. (Counting it made Alpaca look about
 * 0.15% of the trade value worse than it did: $18.50 on the first live BTC cycle.)
 */
export function mirrorComparison(limit = 30) {
  const db = getDb();
  const entries = db.query("SELECT * FROM broker_orders WHERE broker=? AND role='entry' ORDER BY ts DESC LIMIT ?").all(BROKER, limit) as Row[];
  return entries.map((e) => {
    const ax = e.axon_order_id ? db.query('SELECT * FROM orders WHERE id=?').get(e.axon_order_id) as any : null;
    const pos = e.axon_order_id ? db.query('SELECT * FROM positions WHERE entry_order_id=?').get(e.axon_order_id) as any : null;
    const legs = db.query('SELECT * FROM broker_orders WHERE cycle_id=? ORDER BY ts').all(e.cycle_id) as Row[];
    const sum = (side: string) => legs.filter((l) => l.side === side && l.filled_qty > 0).reduce((a, l) => ({ q: a.q + l.filled_qty, usd: a.usd + l.filled_qty * (l.filled_avg_price ?? 0) }), { q: 0, usd: 0 });
    const buy = sum('buy'), sell = sum('sell');
    const open = legs.some((l) => !TERMINAL.has(l.status));
    const simClosed = pos?.status === 'closed';
    const alpacaEntry = buy.q > 0 ? buy.usd / buy.q : null, alpacaExit = sell.q > 0 ? sell.usd / sell.q : null;
    // Sold everything but the fee taken in the coin: price the whole quantity bought. Otherwise (dust left unsold),
    // only what was actually sold.
    const pnlQty = sell.q >= buy.q * 0.99 ? buy.q : sell.q;
    return {
      cycleId: e.cycle_id, ts: e.ts, symbol: e.symbol, axonOrderId: e.axon_order_id, positionId: pos?.id ?? null,
      sim: {
        entryStatus: ax?.status ?? null, entryQty: ax?.filled_qty ?? 0, entryPrice: ax?.avg_price ?? null, limitPrice: ax?.limit_price ?? null,
        exitPrice: pos?.exit_price ?? null, exitReason: pos?.exit_reason ?? null, open: pos?.status === 'open',
        grossPnl: simClosed ? (pos.realized_pnl ?? 0) + (pos.fees ?? 0) : null,
      },
      alpaca: {
        status: e.status === 'skipped' ? 'skipped' : buy.q === 0 ? (open ? 'resting' : 'no fill') : open || sell.q < buy.q * 0.99 ? 'open' : 'closed',
        skipReason: e.status === 'skipped' || e.status === 'rejected' || e.status === 'error' ? e.error : null,
        limitPrice: e.limit_price, entryQty: buy.q, entryPrice: alpacaEntry, exitQty: sell.q, exitPrice: alpacaExit,
        grossPnl: alpacaEntry !== null && alpacaExit !== null && !open ? (alpacaExit - alpacaEntry) * pnlQty : null, legs: legs.length,
      },
      entryDiffBps: alpacaEntry !== null && ax?.avg_price ? ((alpacaEntry - ax.avg_price) / ax.avg_price) * 1e4 : null,
    };
  });
}

/** The process-wide mirror. Reads the environment only; nothing touches the network until start(). */
export const alpacaMirror = AlpacaMirror.fromEnv();
