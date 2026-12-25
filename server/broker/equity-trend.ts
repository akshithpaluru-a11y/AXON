// The 200-day trend rule on SPY, QQQ and the biggest US stocks, paper-traded on Alpaca. scripts/stock-test.ts replayed
// four swing rules on US stocks and ETFs since 2000 and none beat simply holding SPY or QQQ. This one came closest to
// being useful: on SPY it cut the worst drop from -55% to -24% for about 1.8%/yr less return, trading 3 to 4 times a year;
// on the 30 biggest stocks of 2009 it made 11.6%/yr from 2010 against 13.0% for holding them all, with a -23% worst drop
// against -31%. It runs here so its signals and fills can be watched forward before anyone trusts it.
//
// Rule: hold a stock or ETF while its daily close is above its 200-day average; sell when a close comes in below it.
// Each one has its own slot (TREND.sleeves): about $10,000 for SPY and QQQ, $2,000 for each stock.
//  - Closes are Yahoo's daily bars adjusted for dividends, as in the test. A day counts once it has closed (16:00 New
//    York time) plus AFTER_CLOSE_MIN, so the decision uses the official close.
//  - Orders are whole-share market orders (time in force "day"). Sent after the close, Alpaca queues them for the next
//    open, which is the fill the test assumed. A stock priced above its slot is skipped.
//  - Daily bars are fetched again every TREND.refetchMs and once after each close, not on every check.
//  - Money the slots are not using sits in one holding of a T-bill fund (TREND.park) while T-bills pay over 1% a year. The
//    replays always let idle money earn that; Alpaca's paper account pays nothing on cash, so the bot fell short of its own
//    tests (scripts/stock-upgrade-test.ts, item 4: +0.1 to +0.3 points a year since 2007, more while rates are high). Paper
//    accounts pay no dividends either, hence BOXX, which grows in price instead.
// Safety, same as the crypto mirror (alpaca.ts):
//  - paper endpoint only, paper accounts only, keys only from .env; no orders with AXON_ALPACA=off (and so in the demo)
// Without keys (AXON_ALPACA=off or none in .env) it still fetches the daily closes and works out the rule, but sends
// nothing: state "watching", signals only. That is what the public demo shows. AXON_STOCK_SIGNALS=off turns that off too.
//  - client order ids start "trend-", so the crypto mirror's startup clean-up (it cancels "axon-" orders) never touches
//    them, and this never touches the mirror's orders or coins
//  - it sells only shares it bought itself, never more than the account holds
//  - the kill switch (EXEC, RISK) pauses its buys and cancels a buy still queued for the open; sells keep running
//  - a failed start (network down, Alpaca 5xx) is tried again, 30 s doubling to 10 min; bad keys or a non-paper
//    account are not
import { audit, getSetting, setSetting } from '../core/db';
import { log, now } from '../core/util';
import { AlpacaClient, AlpacaError, alpacaConfigFromEnv, type AlpacaOrder, type FetchLike } from './alpaca';

export type Sleeve = { symbol: string; usd: number };
/** Where idle slot money waits. minRate: T-bill yield in % a year under which it stays in cash; minMoveUsd: smaller gaps are left
 *  alone; reserveUsd: account cash that is never put in, so the crypto mirror is not left borrowing. */
export type Park = { symbol: string; rateSymbol: string; minRate: number; minMoveUsd: number; reserveUsd: number };
export const INDEX_ETFS = ['SPY', 'QQQ'];
/** Roughly the 30 largest US companies by market value in mid-2026 (from memory; Alphabet as its class A shares). The
 *  backtest used the same idea in 2009: the biggest companies at the start, kept fixed. */
export const BIG_STOCKS = ['NVDA', 'MSFT', 'AAPL', 'GOOGL', 'AMZN', 'META', 'AVGO', 'TSLA', 'BRK-B', 'JPM', 'WMT', 'LLY', 'ORCL', 'V', 'MA',
  'NFLX', 'XOM', 'COST', 'JNJ', 'PLTR', 'HD', 'ABBV', 'BAC', 'PG', 'AMD', 'UNH', 'KO', 'GE', 'CVX', 'CSCO'];
export const TREND = {
  sleeves: [...INDEX_ETFS.map((symbol) => ({ symbol, usd: 10_000 })), ...BIG_STOCKS.map((symbol) => ({ symbol, usd: 2_000 }))] as Sleeve[],
  park: { symbol: 'BOXX', rateSymbol: '^IRX', minRate: 1, minMoveUsd: 2_667, reserveUsd: 1_000 } as Park, // a thirtieth of the slots' $80k, as tested
  days: 200,
  checkMs: 10 * 60_000,
  afterCloseMin: 20,
  /** daily bars are fetched again after this long, and once after each close */
  refetchMs: 6 * 3_600_000,
  /** pause between Yahoo requests */
  gapMs: 300,
  /** after a refused or failed order, wait this long before sending another for that stock */
  errorRestMs: 6 * 3_600_000,
  /** a start that failed for a passing reason is tried again after this, doubling up to retryMaxMs */
  retryMs: 30_000,
  retryMaxMs: 10 * 60_000,
};
/** Yahoo writes share classes with a dash (BRK-B), Alpaca with a dot (BRK.B). */
export const brokerSymbol = (s: string) => s.replace('-', '.');
const KEY = 'equity_trend';
const DONE = new Set(['filled', 'canceled', 'expired', 'rejected', 'replaced', 'done_for_day', 'stopped', 'suspended']);

/** One day: c adjusted for dividends and splits, raw the split-adjusted close, o the split-adjusted open (if Yahoo has it). */
export type Daily = { d: string; c: number; raw: number; o?: number };
/** A stock split on New York date d: each old share became `ratio` shares (10 for a 10-for-1, 0.1 for a 1-for-10). */
export type Split = { d: string; ratio: number };
export type Signal = { date: string; close: number; raw: number; sma: number; gap: number; above: boolean | null };
type Holding = { qty: number; avg: number; since: number };
type Pending = { clientId: string; id: string | null; side: 'buy' | 'sell'; qty: number; ts: number; signalDate: string; cancelAsked?: boolean };
export type TrendTrade = { symbol: string; side: 'buy' | 'sell'; qty: number; price: number; ts: number; signalDate: string; pnl: number | null };
interface Saved {
  started: number | null;
  /** first close seen for each name. The hold-only comparison buys at the next session's open (openDate), the first
   *  price anyone could have paid after it. `raw` and `open` are only fallbacks: Yahoo restates old prices after a
   *  split, so both are read from the fetched bars whenever they still cover `date`. */
  base: Record<string, { date: string; raw: number; open?: number; openDate?: string }>;
  held: Record<string, Holding>;
  open: Record<string, Pending>;
  attempts: Record<string, number>;
  restUntil: Record<string, number>;
  /** the last 200 fills, for display only */
  trades: TrendTrade[];
  /** closed P&L kept as running sums, so it survives the trade list dropping old fills */
  realizedTotal: number;
  realizedBy: Record<string, number>;
  /** split dates already applied to each holding, so a split is never applied twice */
  splitsApplied: Record<string, string[]>;
  /** the newest closed day the rule has already read for each name, so it never acts on an older one after it */
  seen: Record<string, string>;
}
const fresh = (): Saved => ({ started: null, base: {}, held: {}, open: {}, attempts: {}, restUntil: {}, trades: [], realizedTotal: 0, realizedBy: {}, splitsApplied: {}, seen: {} });

/** The saved state, brought up to date. */
function load(): Saved {
  const saved = getSetting<Partial<Saved>>(KEY, {}), s = { ...fresh(), ...saved } as Saved;
  if (typeof saved.realizedTotal !== 'number' || !saved.realizedBy) {
    // Saved before the running sums existed: start them from the trade list, which still held every fill then.
    s.realizedTotal = 0; s.realizedBy = {};
    for (const x of s.trades) if (x.pnl !== null) { s.realizedTotal += x.pnl; s.realizedBy[x.symbol] = (s.realizedBy[x.symbol] ?? 0) + x.pnl; }
  }
  // Saved before `seen` existed: the day behind each name's latest order is the newest day known to have been read.
  if (!saved.seen) { s.seen = {}; for (const x of [...s.trades, ...Object.entries(s.open).map(([symbol, o]) => ({ symbol, signalDate: o.signalDate }))]) if (x.signalDate > (s.seen[x.symbol] ?? '')) s.seen[x.symbol] = x.signalDate; }
  return s;
}
/** Same setting and shape the paper engine uses (paper.ts setKill); read here directly so this file never imports paper.ts. */
const killSwitchOn = () => getSetting<boolean>('kill_switch', false) === true;
/** Bad keys or a refused account: trying again cannot help. verify() throws status 0 for a non-paper account. A 403 on
 *  an order is Alpaca refusing that one order, not the keys, so only a refused read counts (as in noteError). */
const permanent = (e: unknown) => e instanceof AlpacaError && (e.status === 0 || e.status === 401 || (e.status === 403 && e.method === 'GET'));
const waitText = (ms: number) => (ms < 60_000 ? `${Math.round(ms / 1000)} s` : `${Math.round(ms / 60_000)} min`);

// made once: building a formatter per call cost ~50 us, and every fetch dates ~500 bars for each of 32 names
const NY_FMT = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
/** New York calendar date and minutes after midnight at time t. */
export function nyClock(t: number) {
  const p = Object.fromEntries(NY_FMT.formatToParts(new Date(t)).map((x) => [x.type, x.value]));
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) };
}
/** Daily bars whose session has closed: every earlier day, and today once it is AFTER_CLOSE_MIN past 16:00. */
export function closedBars<T extends { d: string }>(bars: T[], t: number): T[] {
  const ny = nyClock(t);
  return bars.filter((b) => b.d < ny.date || (b.d === ny.date && ny.minutes >= 16 * 60 + TREND.afterCloseMin));
}
/** The rule on the last closed bar: above true means hold, false means be out, null (close exactly on the average) keeps whatever is held. */
export function trendSignal(bars: Daily[], n = TREND.days): Signal | null {
  if (bars.length < n) return null;
  const w = bars.slice(-n), sma = w.reduce((s, b) => s + b.c, 0) / n, last = w[n - 1];
  return { date: last.d, close: last.c, raw: last.raw, sma, gap: last.c / sma - 1, above: last.c > sma ? true : last.c < sma ? false : null };
}

/**
 * About two years of daily bars from Yahoo: c adjusted for dividends and splits (for the rule), raw for valuing shares
 * (split-adjusted over all history, so a split restates every older raw close), and the splits in that window.
 * `blank` lists days Yahoo has a row for but no close.
 */
export async function yahooDaily(symbol: string, fetcher: FetchLike = fetch): Promise<{ bars: Daily[]; splits: Split[]; blank: string[] }> {
  const r = await fetcher(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=2y&interval=1d&includeAdjustedClose=true&events=split`,
    { headers: { 'User-Agent': 'Mozilla/5.0' }, signal: AbortSignal.timeout(15_000) });
  if (!r.ok) throw new Error(`daily bars for ${symbol}: HTTP ${r.status}`);
  const res = ((await r.json()) as any)?.chart?.result?.[0];
  if (!res?.timestamp) throw new Error(`daily bars for ${symbol}: empty response`);
  const q = res.indicators.quote[0], adj: (number | null)[] = res.indicators.adjclose?.[0]?.adjclose ?? q.close;
  const bars: Daily[] = [], blank: string[] = [];
  for (let i = 0; i < res.timestamp.length; i++) {
    const raw = q.close[i], c = adj[i];
    if (raw == null || c == null || !(raw > 0)) { blank.push(nyClock(res.timestamp[i] * 1000).date); continue; }
    const o = q.open?.[i];
    bars.push({ d: nyClock(res.timestamp[i] * 1000).date, c, raw, ...(o > 0 ? { o } : {}) });
  }
  const splits: Split[] = [];
  for (const x of Object.values<any>(res.events?.splits ?? {})) {
    const ratio = Number(x?.numerator) / Number(x?.denominator);
    if (Number.isFinite(ratio) && ratio > 0 && ratio !== 1 && Number.isFinite(Number(x?.date))) splits.push({ d: nyClock(Number(x.date) * 1000).date, ratio });
  }
  return { bars, splits: splits.sort((a, b) => a.d.localeCompare(b.d)), blank };
}

export type TrendState = 'off' | 'no_keys' | 'refused' | 'connecting' | 'ready' | 'watching' | 'error';
type Opts = { sleeves?: Sleeve[]; /** null: idle money stays in cash (also the default when slots are given) */ park?: Park | null; gapMs?: number; refetchMs?: number; watch?: boolean; retryMs?: number; retryMaxMs?: number };

export class EquityTrend {
  state: TrendState = 'off';
  reason = '';
  lastError: { ts: number; msg: string } | null = null;
  lastCheck = 0;
  signals: Record<string, Signal | null> = {};
  private timer: ReturnType<typeof setInterval> | null = null;
  private busy: Promise<void> | null = null;
  private daily = new Map<string, { at: number; bars: Daily[]; splits: Split[]; blank: string[] }>();
  /** names whose newest close is missing from the feed, and the day that is missing (logged once each) */
  private behind = new Map<string, string>();
  private sleeves: Sleeve[];
  private park: Park | null;
  /** the T-bill yield last read, % a year */
  private billRate: number | null = null;
  private gapMs: number;
  private refetchMs: number;
  /** with no broker client: work out the rule anyway and show it, sending nothing */
  private watch: boolean;
  private autoPoll = true;
  private starting: Promise<void> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private retryWait = 0;
  private retryFirstMs: number;
  private retryMaxMs: number;
  /** bumped by stop(), so a start still in flight knows it was called off */
  private runs = 0;
  private paused = false;
  /** called each time a start succeeds, a retried one included (boot shows it on its status line) */
  onReady: (() => void) | null = null;

  constructor(private client: AlpacaClient | null, private fetcher: FetchLike = fetch, private clock: () => number = now, opts: Opts = {}) {
    this.sleeves = opts.sleeves ?? TREND.sleeves;
    this.park = opts.park !== undefined ? opts.park : opts.sleeves ? null : TREND.park;
    this.gapMs = opts.gapMs ?? TREND.gapMs;
    this.refetchMs = opts.refetchMs ?? TREND.refetchMs;
    this.watch = !client && !!opts.watch;
    this.retryFirstMs = opts.retryMs ?? TREND.retryMs;
    this.retryMaxMs = opts.retryMaxMs ?? TREND.retryMaxMs;
  }

  static fromEnv(env: Record<string, string | undefined> = process.env, fetcher?: FetchLike, clock?: () => number, opts: Opts = {}) {
    const cfg = alpacaConfigFromEnv(env);
    if (!cfg.ok) {
      // A paper endpoint that is not Alpaca's is a setup mistake to fix, not a reason to carry on quietly.
      const watch = cfg.state !== 'refused' && (env.AXON_STOCK_SIGNALS ?? '').toLowerCase() !== 'off';
      const t = new EquityTrend(null, fetcher, clock, { ...opts, watch }); t.state = cfg.state; t.reason = cfg.reason; return t;
    }
    const t = new EquityTrend(new AlpacaClient(cfg.keyId, cfg.secret, fetcher), fetcher, clock, opts);
    t.state = 'connecting'; t.reason = 'keys found; connects when AXON finishes starting';
    return t;
  }

  /** Check the paper account, then look at the rule now and every TREND.checkMs. */
  async start(opts: { autoPoll?: boolean } = {}) {
    this.autoPoll = opts.autoPoll !== false;
    if (!this.client) {
      if (!this.watch) return;
      this.state = 'watching';
      this.reason = `signals only, no orders: ${this.reason}`;
      if (opts.autoPoll !== false) this.timer = setInterval(() => void this.check(), TREND.checkMs);
      return;
    }
    // One attempt at a time: a retry firing while another start is under way joins it instead of running twice.
    this.starting ??= this.connect().finally(() => { this.starting = null; });
    return this.starting;
  }

  private async connect() {
    if (this.state === 'ready') return; // already running: a later start never adds a second timer
    this.clearRetry();
    const run = this.runs;
    try {
      await this.client!.verify();
      if (run !== this.runs) return; // stopped while connecting
      this.state = 'ready';
      this.retryWait = 0;
      const etfs = this.sleeves.filter((x) => INDEX_ETFS.includes(x.symbol)), stocks = this.sleeves.length - etfs.length;
      this.reason = `200-day trend on ${[etfs.map((x) => x.symbol).join(' and '), stocks ? `${stocks} big stocks` : ''].filter(Boolean).join(' plus ')}, Alpaca paper`;
      if (this.autoPoll) this.timer = setInterval(() => void this.check(), TREND.checkMs);
      this.onReady?.();
    } catch (e) {
      this.state = 'error'; this.reason = (e as Error).message; this.note(e);
      // Before, one failed start (a network blip at boot) left the runner off until the next restart.
      if (run === this.runs && !permanent(e)) this.retryLater();
    }
  }

  /** Try a failed start again later, waiting twice as long each time up to retryMaxMs. */
  private retryLater() {
    this.retryWait = this.retryWait ? Math.min(this.retryWait * 2, this.retryMaxMs) : this.retryFirstMs;
    this.reason = `${this.reason}; trying again in ${waitText(this.retryWait)}`;
    log('info', 'equity-trend', `could not connect; trying again in ${waitText(this.retryWait)}`);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      // boot only runs the first check after the first start, so a start that comes good later runs its own
      void this.start({ autoPoll: this.autoPoll }).then(() => { if (this.state === 'ready' && this.autoPoll) void this.check(); });
    }, this.retryWait);
  }
  private clearRetry() { if (this.retryTimer) clearTimeout(this.retryTimer); this.retryTimer = null; }

  stop() { this.runs++; this.clearRetry(); if (this.timer) clearInterval(this.timer); this.timer = null; }

  /** One pass: read the closes, settle orders in flight, send an order wherever holdings and the rule disagree. */
  check(): Promise<void> {
    if (this.state !== 'ready' && this.state !== 'watching') return Promise.resolve();
    if (!this.busy) this.busy = this.pass().catch((e) => this.note(e)).finally(() => { this.busy = null; });
    return this.busy;
  }

  private async pass() {
    const t = this.clock(), s = load(), watching = !this.client, killed = !watching && killSwitchOn();
    s.started ??= t;
    if (!watching && killed !== this.paused) {
      this.paused = killed;
      log(killed ? 'warn' : 'info', 'equity-trend', killed ? 'kill switch is on: stock buys are paused, sells still run' : 'kill switch is off: stock buys resume');
    }
    let positions: Map<string, number> | null = null;
    const heldAtBroker = async (sym: string) => {
      positions ??= new Map((await this.client!.positions()).map((p) => [p.symbol, Number(p.qty)]));
      return positions.get(brokerSymbol(sym)) ?? 0;
    };
    /** Shares AXON may sell: what it bought, less any sold outside AXON (forgotten here too). */
    const stillOurs = async (sym: string, held: number) => {
      const qty = Math.min(held, await heldAtBroker(sym));
      if (qty >= held) return held;
      log('warn', 'equity-trend', `${sym}: AXON bought ${held} shares but the account holds ${qty}`);
      if (qty > 0) s.held[sym].qty = qty; else delete s.held[sym];
      return Math.max(0, qty);
    };
    for (const { symbol: sym, usd } of this.sleeves) {
      try {
        let failed = false;
        try { await this.bars(sym, t); }
        catch (e) { // no new order, but one in flight is still settled or cancelled
          if (!this.daily.has(sym)) { // nothing cached (just restarted). A queued buy means nothing is held yet, so no split can matter
            if (!watching && s.open[sym]?.side === 'buy') await this.settle(s, sym);
            if (!watching && killed && s.open[sym]?.side === 'buy') await this.cancelQueuedBuy(s, sym);
            throw e;
          }
          this.note(e, sym); failed = true;
        }
        const hit = this.daily.get(sym)!, read = failed ? null : trendSignal(closedBars(hit.bars, t));
        // Yahoo can drop the newest close for a while (it did for XOM by the open on 2026-12-23, and the day before it
        // said "sell"). An older day is never acted on: whatever is held stays, and the bars are fetched again next check.
        const missing = read && this.missingDay(s, sym, read.date, t), sig = missing ? null : read;
        if (missing) hit.at = 0;
        else if (!failed) { this.signals[sym] = sig; if (sig) s.seen[sym] = sig.date; }
        if (watching) continue;
        if (sig && !s.base[sym]) s.base[sym] = { date: sig.date, raw: sig.raw };
        const baseNow = s.base[sym] ? this.closeOn(sym, s.base[sym].date) : null;
        if (baseNow) { // the fallbacks follow Yahoo's restated prices while the bars still cover them
          s.base[sym].raw = baseNow;
          const from = this.holdFrom(sym, s.base[sym], sig?.date ?? '');
          if (from) { s.base[sym].open = from.price; s.base[sym].openDate = from.date; }
        }
        if (s.open[sym]) await this.settle(s, sym);
        this.applySplits(s, sym);
        if (killed && s.open[sym]?.side === 'buy') await this.cancelQueuedBuy(s, sym);
        if (s.open[sym] || !sig || sig.above === null) continue;
        if ((s.restUntil[sym] ?? 0) > t) continue;
        const held = s.held[sym]?.qty ?? 0;
        if (sig.above && held === 0) {
          const qty = Math.floor(usd / sig.raw);
          if (qty >= 1 && !killed) await this.send(s, sym, 'buy', qty, sig); // the kill switch blocks new buys only
        } else if (!sig.above && held > 0) {
          const qty = await stillOurs(sym, held);
          if (qty > 0) await this.send(s, sym, 'sell', qty, sig);
        }
      } catch (e) { this.note(e, sym); }
    }
    if (!watching && this.park) try { await this.parkIdle(s, this.park, t, killed, stillOurs); } catch (e) { this.note(e, this.park.symbol); }
    this.lastCheck = t;
    if (!watching) setSetting(KEY, s); // signals only: nothing was held or sent, so nothing to remember
  }

  /**
   * Daily closes with the 200-day average for charts, from the bars the runner already cached (never fetches, so
   * it is empty until the first check). `close` is the split-adjusted close the orders trade at. The average is
   * taken on dividend-adjusted closes, exactly as the rule does, then put in the same terms as `close`.
   */
  chart(sym: string, n = 520): { d: string; close: number; avg: number | null }[] | null {
    const hit = this.daily.get(sym);
    if (!hit) return null;
    const bars = closedBars(hit.bars, this.clock()), w = TREND.days;
    let sum = 0;
    const pts = bars.map((b, i) => {
      sum += b.c;
      if (i >= w) sum -= bars[i - w].c;
      return { d: b.d, close: b.raw, avg: i >= w - 1 ? (sum / w) * (b.raw / b.c) : null };
    });
    return pts.slice(-n);
  }

  /** The symbols the runner covers, in slot order. */
  symbols() { return this.sleeves.map((x) => x.symbol); }

  /** Daily bars, fetched again once they are refetchMs old or a close has come in since. */
  private async bars(sym: string, t: number) {
    const c = this.daily.get(sym);
    if (c) {
      const ny = nyClock(t), was = nyClock(c.at), cut = 16 * 60 + TREND.afterCloseMin;
      const closedSince = ny.minutes >= cut && !(was.date === ny.date && was.minutes >= cut);
      if (t - c.at < this.refetchMs && !closedSince) return c.bars;
    }
    if (this.gapMs) await Bun.sleep(this.gapMs);
    const { bars, splits, blank } = await yahooDaily(sym, this.fetcher);
    this.daily.set(sym, { at: t, bars, splits, blank });
    return bars;
  }

  /** The day the feed is missing when its newest close, `have`, is older than one already read or than a blank row; else null. */
  private missingDay(s: Saved, sym: string, have: string, t: number): string | null {
    const known = [s.seen[sym], this.signals[sym]?.date, ...closedBars(this.daily.get(sym)!.blank.map((d) => ({ d })), t).map((b) => b.d)];
    const newest = known.reduce<string>((m, d) => (d && d > m ? d : m), '');
    if (newest <= have) { this.behind.delete(sym); return null; }
    if (this.behind.get(sym) !== newest) log('warn', 'equity-trend', `${sym}: the daily prices are missing the ${newest} close (newest is ${have}); keeping what is held until it is back`);
    this.behind.set(sym, newest);
    return newest;
  }

  /** The split-adjusted close on one date, from the cached bars, if they still cover it. */
  private closeOn(sym: string, date: string) { return this.daily.get(sym)?.bars.find((b) => b.d === date)?.raw ?? null; }

  /**
   * Where "just holding" starts: the first open after the start date's close, up to `upTo` (the last closed day), or null
   * before there is one. The rule's own first orders fill just after that open. Starting from the close before it handed
   * holding an overnight jump nobody could have bought (MSFT closed at 452.15 on Dec 18 and opened at 460.55 on Dec 21).
   */
  private holdFrom(sym: string, b: Saved['base'][string], upTo: string): { date: string; price: number } | null {
    const close = this.closeOn(sym, b.date);
    if (close === null) return b.open && b.openDate ? { date: b.openDate, price: b.open } : { date: b.date, price: b.raw };
    const first = this.daily.get(sym)!.bars.find((x) => x.d > b.date);
    return first && first.d <= upTo ? { date: first.d, price: first.o ?? close } : null;
  }

  /**
   * Scale a holding by each split after the day it was bought (and up to `upTo`, a New York date). Alpaca changes the
   * share count and Yahoo restates every price, so without this the value, open P&L and the sell size are off by the
   * split ratio. Applied dates are saved, so a split is never applied twice.
   */
  private applySplits(s: Saved, sym: string, upTo = '9999-12-31') {
    const h = s.held[sym];
    if (!h) return;
    const from = nyClock(h.since).date;
    for (const x of this.daily.get(sym)?.splits ?? []) {
      const done = s.splitsApplied[sym] ?? [];
      if (x.d <= from || x.d > upTo || done.includes(x.d)) continue;
      const was = h.qty;
      h.qty = +(h.qty * x.ratio).toFixed(6);
      h.avg /= x.ratio;
      s.splitsApplied[sym] = [...done, x.d];
      const name = x.ratio >= 1 ? `${+x.ratio.toFixed(4)}-for-1` : `1-for-${+(1 / x.ratio).toFixed(4)}`;
      log('info', 'equity-trend', `${sym} split ${name} on ${x.d}: the ${was} shares held are now ${h.qty} at ${h.avg.toFixed(2)}`);
      audit('equity-trend', 'trend_split', { symbol: sym, date: x.d, ratio: x.ratio, qtyBefore: was, qtyAfter: h.qty });
    }
  }

  /** With the kill switch on, a buy still queued for the next open is cancelled too, as AXON's resting entries are. */
  private async cancelQueuedBuy(s: Saved, sym: string) {
    const p = s.open[sym];
    if (p.cancelAsked || !p.id) return; // no id yet: the next pass finds it by client id first
    await this.client!.cancelOrder(p.id);
    p.cancelAsked = true;
    log('info', 'equity-trend', `${sym}: kill switch is on, so the queued buy of ${p.qty} was cancelled`);
    audit('equity-trend', 'trend_cancel', { symbol: sym, clientId: p.clientId, reason: 'kill switch' });
    await this.settle(s, sym); // picks up the cancel now if Alpaca has already done it
  }

  /** The slots' money that is in no stock and not promised to one: what they started with, plus booked results, less what the shares cost. */
  private idle(s: Saved) {
    let x = this.sleeves.reduce((a, v) => a + v.usd, 0) + s.realizedTotal;
    for (const { symbol: sym } of this.sleeves) {
      const h = s.held[sym], o = s.open[sym];
      if (h) x -= h.qty * h.avg;
      if (o?.side === 'buy') x -= o.qty * (this.lastClose(sym) ?? 0);
    }
    return Math.max(0, x);
  }
  private lastClose(sym: string) { return closedBars(this.daily.get(sym)?.bars ?? [], this.clock()).at(-1)?.raw ?? null; }

  /**
   * Keep idle slot money in the T-bill fund: one order at a time, at most one a closed day, and only for a gap worth trading.
   * It runs after the slots, so buys queued for the next open have already been taken off and the fund is sold for the same
   * open. If the account's cash has gone below zero (the crypto mirror spent it), enough is sold at once.
   */
  private async parkIdle(s: Saved, P: Park, t: number, killed: boolean, stillOurs: (sym: string, held: number) => Promise<number>) {
    const sym = P.symbol;
    if (s.open[sym]) await this.settle(s, sym);
    if (killed && s.open[sym]?.side === 'buy') await this.cancelQueuedBuy(s, sym);
    await this.bars(sym, t);
    this.applySplits(s, sym);
    const rates = closedBars(await this.bars(P.rateSymbol, t), t), bar = closedBars(this.daily.get(sym)!.bars, t).at(-1);
    this.billRate = rates.at(-1)?.raw ?? null;
    if (s.open[sym] || !bar || this.billRate === null || (s.restUntil[sym] ?? 0) > t) return;
    const cash = Number((await this.client!.account()).cash);
    if (!Number.isFinite(cash)) return;
    const held = s.held[sym]?.qty ?? 0, has = held * bar.raw, short = cash < 0;
    const promised = this.sleeves.reduce((a, { symbol }) => a + (s.open[symbol]?.side === 'buy' ? s.open[symbol].qty * (this.lastClose(symbol) ?? 0) : 0), 0);
    const want = this.billRate > P.minRate ? Math.max(0, Math.min(this.idle(s), cash - promised + has - P.reserveUsd)) : 0, gap = want - has;
    if (!short && Object.keys(s.attempts).some((k) => k.startsWith(`${sym}|${bar.d}|`))) return; // moved on this close already
    if (want > 0 && !short && Math.abs(gap) < P.minMoveUsd) return;
    const why = (side: 'buy' | 'sell', n: number) => ({ date: bar.d, detail: { close: bar.raw, idle: Math.round(this.idle(s)), billRate: this.billRate },
      say: `idle money: ${side} ${n} ${sym} at the next open, so about $${Math.round(want).toLocaleString('en-US')} earns the T-bill rate (${this.billRate!.toFixed(2)}% a year)` });
    if (gap > 0) {
      const qty = Math.floor(gap / bar.raw);
      if (qty >= 1 && !killed) await this.order(s, sym, 'buy', qty, why('buy', qty));
    } else if (gap < 0 && held > 0) {
      const mine = await stillOurs(sym, held), qty = want > 0 ? Math.min(mine, Math.ceil(-gap / bar.raw)) : mine;
      if (qty > 0) await this.order(s, sym, 'sell', qty, why('sell', qty));
    }
  }

  private send(s: Saved, sym: string, side: 'buy' | 'sell', qty: number, sig: Signal) {
    return this.order(s, sym, side, qty, { date: sig.date, detail: { close: sig.close, sma: sig.sma },
      say: `${sym} closed ${sig.above ? 'above' : 'below'} its 200-day average on ${sig.date} (${(sig.gap * 100).toFixed(1)}%): ${side} ${qty} at the next open` });
  }

  private async order(s: Saved, sym: string, side: 'buy' | 'sell', qty: number, sig: { date: string; detail: Record<string, unknown>; say: string }) {
    const k = `${sym}|${sig.date}|${side}`, n = (s.attempts[k] ?? 0) + 1;
    for (const x of Object.keys(s.attempts)) if (x.startsWith(`${sym}|`) && x !== k) delete s.attempts[x]; // only this ETF's latest decision counts
    s.attempts[k] = n;
    const clientId = `trend-${sym}-${side}-${sig.date.replaceAll('-', '')}-${n}`;
    s.open[sym] = { clientId, id: null, side, qty, ts: this.clock(), signalDate: sig.date };
    setSetting(KEY, s); // remembered before sending, so a crash mid-request is looked up by client id, not sent twice
    try {
      const o = await this.client!.submitOrder({ symbol: brokerSymbol(sym), qty: String(qty), side, type: 'market', time_in_force: 'day', client_order_id: clientId });
      s.open[sym].id = o.id;
      audit('equity-trend', 'trend_order', { symbol: sym, side, qty, clientId, ...sig.detail, signalDate: sig.date });
      log('info', 'equity-trend', sig.say);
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
      const ts = Date.parse(o.updated_at ?? '') || this.clock();
      this.applySplits(s, sym, nyClock(ts).date); // a split before this fill changed the shares and price it traded against
      const h = s.held[sym];
      let pnl: number | null = null;
      // `since` is the fill time, not this check's time, so a split is matched to the right side of the purchase
      if (p.side === 'buy') s.held[sym] = h ? { qty: h.qty + filled, avg: (h.avg * h.qty + price * filled) / (h.qty + filled), since: h.since } : { qty: filled, avg: price, since: ts };
      else if (h) {
        pnl = (price - h.avg) * filled;
        if (h.qty - filled > 1e-9) h.qty -= filled; else delete s.held[sym];
      }
      if (pnl !== null) { s.realizedTotal += pnl; s.realizedBy[sym] = (s.realizedBy[sym] ?? 0) + pnl; }
      s.trades = [...s.trades, { symbol: sym, side: p.side, qty: filled, price, ts, signalDate: p.signalDate, pnl }].slice(-200);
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
    const s = load(), realized = s.realizedTotal; // the running sum: the trade list keeps only the last 200 fills
    const buysPaused = this.state === 'ready' && killSwitchOn();
    const rows = this.sleeves.map(({ symbol: sym, usd }) => {
      const sig = this.signals[sym] ?? null, h = s.held[sym] ?? null, b = s.base[sym] ?? null;
      const from = b && sig ? this.holdFrom(sym, b, sig.date) : null;
      // Shares are valued at the newest close in the bars: they are already restated for a split, and they are there even
      // while the rule waits for a missing day and has no signal.
      const px = closedBars(this.daily.get(sym)?.bars ?? [], this.clock()).at(-1)?.raw ?? sig?.raw ?? null;
      return {
        symbol: sym, kind: INDEX_ETFS.includes(sym) ? 'etf' : 'stock', usd, signal: sig,
        want: sig?.above === true ? 'hold' : sig?.above === false ? 'out' : null,
        /** the rule says hold but one share costs more than the slot */
        tooPricey: !!sig && sig.raw > usd,
        held: h, value: h && px !== null ? h.qty * px : null, unrealized: h && px !== null ? (px - h.avg) * h.qty : null,
        pending: s.open[sym] ? { side: s.open[sym].side, qty: s.open[sym].qty, since: s.open[sym].ts } : null,
        realized: s.realizedBy[sym] ?? 0,
        holdOnly: sig && from ? { since: from.date, ret: sig.raw / from.price - 1 } : null,
      };
    });
    const sum = (xs: (number | null)[]) => xs.reduce<number>((a, x) => a + (x ?? 0), 0);
    const P = this.client ? this.park : null, ph = P ? s.held[P.symbol] ?? null : null, ppx = P ? this.lastClose(P.symbol) : null;
    const park = P && {
      symbol: P.symbol, held: ph, last: ppx, value: ph && ppx !== null ? ph.qty * ppx : null, unrealized: ph && ppx !== null ? (ppx - ph.avg) * ph.qty : null,
      realized: s.realizedBy[P.symbol] ?? 0, idle: this.idle(s), rate: this.billRate,
      pending: s.open[P.symbol] ? { side: s.open[P.symbol].side, qty: s.open[P.symbol].qty, since: s.open[P.symbol].ts } : null,
    };
    // the fund holds the slots' own money, so what it makes belongs to the rule's result
    const unrealized = sum([...rows.map((r) => r.unrealized), park?.unrealized ?? 0]), slots = sum(rows.map((r) => r.usd));
    const based = rows.filter((r) => r.holdOnly), basedUsd = sum(based.map((r) => r.usd));
    return {
      state: this.state, lastCheck: this.lastCheck || null, lastError: this.lastError, started: s.started, buysPaused,
      reason: buysPaused ? `buys paused by the kill switch, sells still run; ${this.reason}` : this.reason,
      rule: 'hold while the daily close is above the 200-day average, sell when it closes below', realized,
      totals: {
        slots: rows.length, slotUsd: slots, ruleSaysHold: rows.filter((r) => r.want === 'hold').length, holding: rows.filter((r) => r.held).length,
        invested: sum(rows.map((r) => r.value)), realized, unrealized, ruleReturn: (realized + unrealized) / slots,
        /** buying every slot's dollars at the first open after the start and holding, weighted by slot size like ruleReturn
         *  (a plain average made each $2k stock count as much as SPY's $10k) */
        holdOnly: basedUsd ? sum(based.map((r) => r.usd * r.holdOnly!.ret)) / basedUsd : null,
      },
      symbols: rows, park,
      trades: s.trades.slice(-60).reverse(),
    };
  }
}

export const equityTrend = EquityTrend.fromEnv();
