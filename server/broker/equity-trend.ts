// The 200-day trend rule on SPY and QQQ, paper-traded on Alpaca. scripts/stock-test.ts replayed four swing rules on
// US stocks and ETFs since 2000 and none beat simply holding SPY or QQQ. This one came closest to being useful: on SPY it
// cut the worst drop from -55% to -24% for about 1.8%/yr less return, trading 3 to 4 times a year. It runs here so its
// signals and fills can be watched forward before anyone trusts it.
//
// Rule: hold an ETF while its daily close is above its 200-day average; sell when a close comes in below it.
//  - Closes are Yahoo's daily bars adjusted for dividends, as in the test. A day counts once it has closed (16:00 New
//    York time) plus AFTER_CLOSE_MIN, so the decision uses the official close.
//  - Orders are whole-share market orders (time in force "day"). Sent after the close, Alpaca queues them for the next
//    open, which is the fill the test assumed. Each slot buys about NOTIONAL_USD of the ETF.
// Safety, same as the crypto mirror (alpaca.ts):
//  - paper endpoint only, paper accounts only, keys only from .env; off with AXON_ALPACA=off (and so in the demo)
//  - client order ids start "trend-", so the crypto mirror's startup clean-up (it cancels "axon-" orders) never touches
//    them, and this never touches the mirror's orders or coins
//  - it sells only shares it bought itself, never more than the account holds
import { audit, getSetting, setSetting } from '../core/db';
import { log, now } from '../core/util';
import { AlpacaClient, AlpacaError, alpacaConfigFromEnv, type AlpacaOrder, type FetchLike } from './alpaca';

export const TREND = {
  symbols: ['SPY', 'QQQ'],
  days: 200,
  notionalUsd: 10_000,
  checkMs: 10 * 60_000,
  afterCloseMin: 20,
  /** after a refused or failed order, wait this long before sending another for that ETF */
  errorRestMs: 6 * 3_600_000,
};
const KEY = 'equity_trend';
const DONE = new Set(['filled', 'canceled', 'expired', 'rejected', 'replaced', 'done_for_day', 'stopped', 'suspended']);

export type Daily = { d: string; c: number; raw: number };
export type Signal = { date: string; close: number; raw: number; sma: number; gap: number; above: boolean | null };
type Holding = { qty: number; avg: number; since: number };
type Pending = { clientId: string; id: string | null; side: 'buy' | 'sell'; qty: number; ts: number; signalDate: string };
export type TrendTrade = { symbol: string; side: 'buy' | 'sell'; qty: number; price: number; ts: number; signalDate: string; pnl: number | null };
interface Saved {
  started: number | null;
  /** first close seen for each ETF (raw, split-adjusted): the hold-only comparison starts here */
  base: Record<string, { date: string; raw: number }>;
  held: Record<string, Holding>;
  open: Record<string, Pending>;
  attempts: Record<string, number>;
  restUntil: Record<string, number>;
  trades: TrendTrade[];
}
const fresh = (): Saved => ({ started: null, base: {}, held: {}, open: {}, attempts: {}, restUntil: {}, trades: [] });

/** New York calendar date and minutes after midnight at time t. */
export function nyClock(t: number) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })
    .formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) };
}
/** Daily bars whose session has closed: every earlier day, and today once it is AFTER_CLOSE_MIN past 16:00. */
export function closedBars(bars: Daily[], t: number) {
  const ny = nyClock(t);
  return bars.filter((b) => b.d < ny.date || (b.d === ny.date && ny.minutes >= 16 * 60 + TREND.afterCloseMin));
}
/** The rule on the last closed bar: above true means hold, false means be out, null (close exactly on the average) keeps whatever is held. */
export function trendSignal(bars: Daily[], n = TREND.days): Signal | null {
  if (bars.length < n) return null;
  const w = bars.slice(-n), sma = w.reduce((s, b) => s + b.c, 0) / n, last = w[n - 1];
  return { date: last.d, close: last.c, raw: last.raw, sma, gap: last.c / sma - 1, above: last.c > sma ? true : last.c < sma ? false : null };
}

/** About two years of daily bars from Yahoo: c adjusted for dividends and splits (for the rule), raw for valuing shares. */
export async function yahooDaily(symbol: string, fetcher: FetchLike = fetch): Promise<Daily[]> {
  const r = await fetcher(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=2y&interval=1d&includeAdjustedClose=true`,
    { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`daily bars for ${symbol}: HTTP ${r.status}`);
  const res = ((await r.json()) as any)?.chart?.result?.[0];
  if (!res?.timestamp) throw new Error(`daily bars for ${symbol}: empty response`);
  const q = res.indicators.quote[0], adj: (number | null)[] = res.indicators.adjclose?.[0]?.adjclose ?? q.close;
  const out: Daily[] = [];
  for (let i = 0; i < res.timestamp.length; i++) {
    const raw = q.close[i], c = adj[i];
    if (raw == null || c == null || !(raw > 0)) continue;
    out.push({ d: nyClock(res.timestamp[i] * 1000).date, c, raw });
  }
  return out;
}

export type TrendState = 'off' | 'no_keys' | 'refused' | 'connecting' | 'ready' | 'error';

export class EquityTrend {
  state: TrendState = 'off';
  reason = '';
  lastError: { ts: number; msg: string } | null = null;
  lastCheck = 0;
  signals: Record<string, Signal | null> = {};
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy: Promise<void> | null = null;

  constructor(private client: AlpacaClient | null, private fetcher: FetchLike = fetch, private clock: () => number = now) {}

  static fromEnv(env: Record<string, string | undefined> = process.env, fetcher?: FetchLike, clock?: () => number) {
    const cfg = alpacaConfigFromEnv(env);
    if (!cfg.ok) { const t = new EquityTrend(null, fetcher, clock); t.state = cfg.state; t.reason = cfg.reason; return t; }
    const t = new EquityTrend(new AlpacaClient(cfg.keyId, cfg.secret, fetcher), fetcher, clock);
    t.state = 'connecting'; t.reason = 'keys found; connects when AXON finishes starting';
    return t;
  }

  /** Check the paper account, then look at the rule now and every TREND.checkMs. */
  async start(opts: { autoPoll?: boolean } = {}) {
    if (!this.client) return;
    try {
      await this.client.verify();
      this.state = 'ready';
      this.reason = `200-day trend on ${TREND.symbols.join(' and ')}, about $${TREND.notionalUsd.toLocaleString('en-US')} each, Alpaca paper`;
      if (opts.autoPoll !== false) this.timer = setInterval(() => void this.check(), TREND.checkMs);
    } catch (e) {
      this.state = 'error'; this.reason = (e as Error).message; this.note(e);
    }
  }
  stop() { if (this.timer) clearInterval(this.timer); this.timer = null; }

  /** One pass: read the closes, settle orders in flight, send an order wherever holdings and the rule disagree. */
  check(): Promise<void> {
    if (this.state !== 'ready') return Promise.resolve();
    if (!this.busy) this.busy = this.pass().catch((e) => this.note(e)).finally(() => { this.busy = null; });
    return this.busy;
  }

  private async pass() {
    const t = this.clock(), s = { ...fresh(), ...getSetting<Partial<Saved>>(KEY, {}) } as Saved;
    s.started ??= t;
    let positions: Map<string, number> | null = null;
    const heldAtBroker = async (sym: string) => {
      positions ??= new Map((await this.client!.positions()).map((p) => [p.symbol, Number(p.qty)]));
      return positions.get(sym) ?? 0;
    };
    for (const sym of TREND.symbols) {
      try {
        const sig = trendSignal(closedBars(await yahooDaily(sym, this.fetcher), t));
        this.signals[sym] = sig;
        if (sig && !s.base[sym]) s.base[sym] = { date: sig.date, raw: sig.raw };
        if (s.open[sym]) await this.settle(s, sym);
        if (s.open[sym] || !sig || sig.above === null) continue;
        if ((s.restUntil[sym] ?? 0) > t) continue;
        const held = s.held[sym]?.qty ?? 0;
        if (sig.above && held === 0) {
          const qty = Math.floor(TREND.notionalUsd / sig.raw);
          if (qty >= 1) await this.send(s, sym, 'buy', qty, sig);
        } else if (!sig.above && held > 0) {
          const qty = Math.min(held, await heldAtBroker(sym));
          if (qty < held) { // shares sold outside AXON: only what is left is ours to sell
            log('warn', 'equity-trend', `${sym}: AXON bought ${held} shares but the account holds ${qty}`);
            if (qty <= 0) { delete s.held[sym]; continue; }
            s.held[sym].qty = qty;
          }
          await this.send(s, sym, 'sell', qty, sig);
        }
      } catch (e) { this.note(e, sym); }
    }
    this.lastCheck = t;
    setSetting(KEY, s);
  }

  private async send(s: Saved, sym: string, side: 'buy' | 'sell', qty: number, sig: Signal) {
    const k = `${sym}|${sig.date}|${side}`, n = (s.attempts[k] ?? 0) + 1;
    for (const x of Object.keys(s.attempts)) if (x.startsWith(`${sym}|`) && x !== k) delete s.attempts[x]; // only this ETF's latest decision counts
    s.attempts[k] = n;
    const clientId = `trend-${sym}-${side}-${sig.date.replaceAll('-', '')}-${n}`;
    s.open[sym] = { clientId, id: null, side, qty, ts: this.clock(), signalDate: sig.date };
    setSetting(KEY, s); // remembered before sending, so a crash mid-request is looked up by client id, not sent twice
    try {
      const o = await this.client!.submitOrder({ symbol: sym, qty: String(qty), side, type: 'market', time_in_force: 'day', client_order_id: clientId });
      s.open[sym].id = o.id;
      audit('equity-trend', 'trend_order', { symbol: sym, side, qty, clientId, close: sig.close, sma: sig.sma, signalDate: sig.date });
      log('info', 'equity-trend', `${sym} closed ${sig.above ? 'above' : 'below'} its 200-day average on ${sig.date} (${(sig.gap * 100).toFixed(1)}%): ${side} ${qty} at the next open`);
    } catch (e) {
      // Refused (buying power, a bad quantity...): unless Alpaca has it under this client id after all, nothing was
      // sent; rest before trying again. Anything else (a timeout, a 5xx, 429) stays pending and is looked up next pass.
      if (e instanceof AlpacaError && e.status >= 400 && e.status < 500 && e.status !== 429) {
        const found = await this.client!.orderByClientId(clientId).catch(() => null);
        if (found) { s.open[sym].id = found.id; return; }
        delete s.open[sym]; s.restUntil[sym] = this.clock() + TREND.errorRestMs;
      }
      throw e;
    }
  }

  /** Follow an order in flight; record what filled once Alpaca is done with it. */
  private async settle(s: Saved, sym: string) {
    const p = s.open[sym];
    let o: AlpacaOrder;
    try { o = p.id ? await this.client!.getOrder(p.id) : await this.client!.orderByClientId(p.clientId); }
    catch (e) {
      if (e instanceof AlpacaError && e.status === 404 && !p.id) { delete s.open[sym]; return; } // never reached Alpaca
      throw e;
    }
    p.id = o.id;
    if (!DONE.has(o.status)) return;
    const filled = Number(o.filled_qty ?? 0), price = Number(o.filled_avg_price ?? 0);
    if (filled > 0 && price > 0) {
      const h = s.held[sym];
      let pnl: number | null = null;
      if (p.side === 'buy') s.held[sym] = h ? { qty: h.qty + filled, avg: (h.avg * h.qty + price * filled) / (h.qty + filled), since: h.since } : { qty: filled, avg: price, since: this.clock() };
      else if (h) {
        pnl = (price - h.avg) * filled;
        if (h.qty - filled > 1e-9) h.qty -= filled; else delete s.held[sym];
      }
      s.trades = [...s.trades, { symbol: sym, side: p.side, qty: filled, price, ts: Date.parse(o.updated_at ?? '') || this.clock(), signalDate: p.signalDate, pnl }].slice(-200);
      audit('equity-trend', 'trend_fill', { symbol: sym, side: p.side, qty: filled, price, status: o.status });
      log('info', 'equity-trend', `${sym} ${p.side} ${filled} filled at ${price.toFixed(2)}${pnl !== null ? ` (${pnl >= 0 ? '+' : '-'}$${Math.abs(pnl).toFixed(2)})` : ''}`);
    } else if (o.status !== 'filled') {
      log('warn', 'equity-trend', `${sym} ${p.side} order ${o.status} with nothing filled; the rule is checked again next pass`);
      if (o.status === 'rejected') s.restUntil[sym] = this.clock() + TREND.errorRestMs;
    }
    delete s.open[sym];
  }

  private note(e: unknown, sym?: string) {
    const msg = `${sym ? `${sym}: ` : ''}${(e as Error)?.message ?? String(e)}`;
    this.lastError = { ts: this.clock(), msg };
    log('warn', 'equity-trend', msg);
    if (e instanceof AlpacaError && (e.status === 401 || (e.status === 403 && e.method === 'GET'))) { this.state = 'error'; this.reason = msg; this.stop(); }
  }

  status() {
    const s = { ...fresh(), ...getSetting<Partial<Saved>>(KEY, {}) } as Saved;
    const realized = s.trades.reduce((a, x) => a + (x.pnl ?? 0), 0);
    return {
      state: this.state, reason: this.reason, lastCheck: this.lastCheck || null, lastError: this.lastError, started: s.started,
      rule: 'hold while the daily close is above the 200-day average, sell when it closes below', notionalUsd: TREND.notionalUsd, realized,
      symbols: TREND.symbols.map((sym) => {
        const sig = this.signals[sym] ?? null, h = s.held[sym] ?? null, b = s.base[sym] ?? null;
        return {
          symbol: sym, signal: sig, want: sig?.above === true ? 'hold' : sig?.above === false ? 'out' : null,
          held: h, unrealized: h && sig ? (sig.raw - h.avg) * h.qty : null,
          pending: s.open[sym] ? { side: s.open[sym].side, qty: s.open[sym].qty, since: s.open[sym].ts } : null,
          realized: s.trades.filter((x) => x.symbol === sym).reduce((a, x) => a + (x.pnl ?? 0), 0),
          holdOnly: b && sig ? { since: b.date, ret: sig.raw / b.raw - 1 } : null,
        };
      }),
      trades: s.trades.slice(-20).reverse(),
    };
  }
}

export const equityTrend = EquityTrend.fromEnv();
