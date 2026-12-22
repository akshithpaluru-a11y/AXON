// "Setups today": every signal a live strategy fired and what became of it (traded, refused by the risk gate, skipped
// by scoring, a limit order that never filled, or still being decided), read back from the candidate, order, position
// and shadow records written at the time. Plus how often the live strategies fire at all: the same code replayed over
// the last 30 days of hourly bars, and the rate in the year-long test. A quiet day and a broken bot look the same on
// the trade list; these numbers tell them apart.
import { getDb, pj } from '../core/db';
import { now } from '../core/util';
import { tfMs, type Timeframe } from '../../shared/timeframes';
import { mergeCandles } from '../../shared/candles';
import type { Candle } from '../../shared/types';
import { strategyById } from './strategies';
import { WINDOW } from './backtest';
import { loadHistory } from './history';
import { deepResult } from './deep-evidence';
import { VENUE } from './exec-config';

/** 'signal': passed scoring on the public demo, which places no trades. */
export type SetupResult = 'traded' | 'refused' | 'skipped' | 'unfilled' | 'deciding' | 'signal';
export interface Setup {
  id: string; ts: number; strategy: string; asset: string; instrument: string; direction: 'long' | 'short';
  result: SetupResult; reason: string | null; score: number | null;
  positionId: string | null; pnl: number | null;
  /** The signal followed as if taken (the shadow trade), in R: 1R = the distance from entry to stop. */
  shadow: { status: string; entry: number | null; stop: number; target: number; r: number | null; live: boolean; exitReason: string | null } | null;
}

const REJECT_LABEL: [RegExp, (m: string) => string][] = [
  [/^market_breadth: .*\(shorts need under/, (m) => `market too strong to short: ${m.replace(/^market_breadth: /, '')}`],
  [/^market_breadth: /, (m) => `market too weak: ${m.replace(/^market_breadth: /, '')}`],
  [/^signals_only/, () => 'passed scoring; this demo places no trades'],
  [/^regime_mismatch/, () => 'wrong market type for this strategy'],
  [/^score (\d+) < (\d+)/, (m) => m.replace(/^score (\d+) < (\d+).*/, 'score $1 under the $2 needed')],
  [/^insufficient data/, (m) => m],
  [/^no valid book/, () => 'no valid order book to price the order'],
  [/already outside stop\/target/, () => 'price had already moved past the stop or target'],
];
const rejectLabel = (r: string) => { for (const [re, f] of REJECT_LABEL) if (re.test(r)) return f(r); return r.replace(/_/g, ' '); };

/** Every live-strategy signal decided at or after `since`, newest first. `price` gives the latest price for open shadows. */
export function setupsSince(since: number, price: (instrument: string) => number | null): Setup[] {
  const db = getDb();
  const cands = db.query('SELECT id, ts, instrument, strategy, direction, score, status, reasons, order_id FROM candidates WHERE ts >= ? ORDER BY ts DESC LIMIT 200').all(since) as any[];
  return cands.map((c) => {
    const order = c.order_id ? db.query('SELECT status, reject_reason, position_id FROM orders WHERE id=?').get(c.order_id) as any : null;
    const pos = order?.position_id ? db.query('SELECT id, status, realized_pnl FROM positions WHERE id=?').get(order.position_id) as any : null;
    const sh = db.query('SELECT * FROM shadow_trades WHERE candidate_id=? LIMIT 1').get(c.id) as any;
    const reasons = pj<any>(c.reasons, {});
    let result: SetupResult, reason: string | null = null;
    if (pos) { result = 'traded'; reason = pos.status === 'open' ? 'position open' : 'position closed'; }
    else if (c.status === 'risk_rejected' || order?.status === 'rejected') { result = 'refused'; reason = order?.reject_reason ?? 'refused by the risk gate'; }
    else if (order && (order.status === 'cancelled' || order.status === 'expired')) { result = 'unfilled'; reason = 'the limit order rested unfilled and was cancelled'; }
    else if (c.status === 'rejected') { const why = String(reasons.reject ?? 'rejected'); result = why.startsWith('signals_only') ? 'signal' : 'skipped'; reason = rejectLabel(why); }
    else if (c.status === 'expired') { result = 'skipped'; reason = reasons.reject ? String(reasons.reject) : 'the signal was too old to route by the time it was scored'; }
    else { result = 'deciding'; reason = order ? 'limit order resting at the bid' : 'being scored and checked'; }
    const short = c.direction === 'short';
    let shadow: Setup['shadow'] = null;
    if (sh) {
      const fut = VENUE === 'futures';
      const closedR = fut ? (sh.r_mult_fut ?? sh.r_mult) : sh.r_mult;
      let r: number | null = sh.status === 'closed' ? closedR : null;
      const live = sh.status === 'open' && sh.entry != null;
      if (live) {
        const p = price(sh.instrument), risk = short ? sh.stop - sh.entry : sh.entry - sh.stop;
        if (p != null && risk > 0) r = (short ? sh.entry - p : p - sh.entry) / risk;
      }
      shadow = { status: sh.status, entry: sh.entry ?? null, stop: sh.stop, target: sh.target, r, live, exitReason: sh.exit_reason ?? null };
    }
    return {
      id: c.id, ts: c.ts, strategy: String(c.strategy).split('@')[0], asset: String(c.instrument).split(':')[1]?.replace(/-USD$/, '') ?? c.instrument,
      instrument: c.instrument, direction: short ? 'short' : 'long', result, reason, score: c.score ?? null,
      positionId: pos?.id ?? null, pnl: pos?.status === 'closed' ? pos.realized_pnl : null, shadow,
    };
  });
}

export interface RecentRate { from: number; days: { d: string; n: number }[]; perDay: number; coins: number; strategies: string[]; skipped: string[] }
let cache: { key: string; v: RecentRate } | null = null;

/**
 * How many setups the live strategies found per day over the last `days` days: their own code replayed on the long
 * history topped up with the bars in memory, on the same trailing window the live evaluator uses. Days are the
 * caller's local days (tzOffsetMin as from Date.getTimezoneOffset). Cached until the next hourly bar.
 * Only 1h strategies are replayed (5m/15m over 30 days would cost too much per request); others are listed in skipped.
 */
export function recentRate(live: { id: string; tf: string; params: Record<string, number> | null }[], coins: string[], liveBars: (asset: string, tf: Timeframe) => Candle[],
  days = 30, tzOffsetMin = 0, load: (asset: string, tf: string, from: number) => Candle[] = (a, tf, from) => loadHistory(a, tf, from)): RecentRate {
  const t = now();
  const key = `${Math.floor(t / 3_600_000)}|${tzOffsetMin}|${days}|${live.map((s) => `${s.id}:${JSON.stringify(s.params)}`).join(',')}|${coins.length}`;
  if (cache?.key === key) return cache.v;
  const H = tfMs('1h');
  const dayOf = (ms: number) => new Date(ms - tzOffsetMin * 60_000).toISOString().slice(0, 10);
  const today = dayOf(t);
  const from = Date.parse(`${today}T00:00:00Z`) + tzOffsetMin * 60_000 - (days - 1) * 86_400_000;
  const counts = new Map<string, number>();
  const run = live.filter((s) => s.tf === '1h' && strategyById.has(s.id));
  for (const a of coins) {
    if (!run.length) break;
    const b = mergeCandles(load(a, '1h', from - (WINDOW + 5) * H), liveBars(a, '1h')).filter((c) => c.t + H <= t);
    for (let k = 0; k < b.length; k++) {
      const decided = b[k].t + H;
      if (decided < from) continue;
      const win = b.slice(Math.max(0, k + 1 - WINDOW), k + 1);
      for (const s of run) {
        const def = strategyById.get(s.id)!;
        if (def.evaluate(win, { ...def.defaults, ...(s.params ?? {}) })) counts.set(dayOf(decided), (counts.get(dayOf(decided)) ?? 0) + 1);
      }
    }
  }
  const out: { d: string; n: number }[] = [];
  for (let i = days - 1; i >= 0; i--) { const d = dayOf(t - i * 86_400_000); out.push({ d, n: counts.get(d) ?? 0 }); }
  const full = out.slice(0, -1); // today is not over yet
  const v: RecentRate = { from, days: out, perDay: full.length ? full.reduce((a, x) => a + x.n, 0) / full.length : 0, coins: coins.length,
    strategies: run.map((s) => s.id), skipped: live.filter((s) => !run.includes(s)).map((s) => s.id) };
  cache = { key, v };
  return v;
}

/** Trades a day in the year-long test, summed over the live strategies that have a result. */
export function longRunRate(live: { id: string; params: Record<string, number> | null }[]): { perDay: number; strategies: string[] } | null {
  let perDay = 0; const ids: string[] = [];
  for (const s of live) {
    const r = deepResult(s.id, s.params ?? undefined);
    if (!r || r.to <= r.from) continue;
    perDay += r.all.n / ((r.to - r.from) / 86_400_000);
    ids.push(s.id);
  }
  return ids.length ? { perDay, strategies: ids } : null;
}
