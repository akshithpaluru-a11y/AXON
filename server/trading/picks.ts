// What the bot is in right now and the prices it acts on, in one list: for the COPY page and scripts/picks.ts. It reports
// the paper bot's own trades. Nothing here is fitted to a person, and the order of the list is not a forecast: in
// scripts/stock-picks-test.ts the three strongest names did not reliably beat three picked at random.
import type { EquityTrend } from '../broker/equity-trend';
import type { Position, WorkingOrder } from './paper';
import { STOCK_NAMES } from '../../shared/stock-names';

export interface StockPick {
  symbol: string; name: string;
  doing: 'holding' | 'buying' | 'selling';
  qty: number; entry: number | null; since: number | null;
  last: number | null; lastDate: string | null;
  /** the 200-day average in today's prices: a daily close under it sells at the next open. It is the only exit. */
  line: number | null; lineWeekAgo: number | null;
  /** how far the last close is above the line, as a share of the line */
  room: number | null;
  pnl: number | null; pnlPct: number | null;
}
export interface CoinPick {
  id: string; coin: string; side: 'long' | 'short'; manual: boolean; strategy: string;
  qty: number; entry: number; since: number; now: number | null;
  /** the stop in force, and where it started; `locked` is what the trade would make at that stop, before fees */
  stop: number; stopStart: number; locked: number;
  target: number; targetResting: boolean;
  timerAt: number; pnl: number | null; pnlPct: number | null;
}
export interface WaitingEntry { id: string; coin: string; side: 'long' | 'short'; limit: number; now: number | null; stop: number | null; target: number | null; expiresAt: number | null }

export interface PicksInput {
  now: number;
  trend: ReturnType<EquityTrend['status']>;
  /** the last 6 closed days of a stock, oldest first, with the average in that day's prices */
  chart: (symbol: string) => { avg: number | null }[] | null;
  positions: Position[]; working: WorkingOrder[];
  price: (instrument: string, side: 'long' | 'short') => number | null;
}

export function picksList(x: PicksInput) {
  const stocks: StockPick[] = [];
  for (const r of x.trend.symbols) {
    if (!r.held && !r.pending) continue;
    const s = r.signal, h = r.held, week = x.chart(r.symbol), line = s ? (s.sma * s.raw) / s.close : null;
    stocks.push({
      symbol: r.symbol, name: STOCK_NAMES[r.symbol] ?? r.symbol,
      doing: r.pending ? (r.pending.side === 'buy' ? 'buying' : 'selling') : h && r.want === 'out' ? 'selling' : 'holding',
      qty: h?.qty ?? r.pending?.qty ?? 0, entry: h?.avg ?? null, since: h?.since ?? null,
      last: s?.raw ?? null, lastDate: s?.date ?? null,
      line, lineWeekAgo: week && week.length >= 6 ? week[week.length - 6].avg : null, room: s?.gap ?? null,
      pnl: r.unrealized, pnlPct: h && r.unrealized !== null ? r.unrealized / (h.avg * h.qty) : null,
    });
  }
  // changes first, then the most room above the line
  stocks.sort((a, b) => Number(a.doing === 'holding') - Number(b.doing === 'holding') || (b.room ?? -9) - (a.room ?? -9));

  const coins: CoinPick[] = x.positions.map((p) => {
    const dir = p.side === 'short' ? -1 : 1, now = x.price(p.instrument, p.side), stop: number = p.meta?.lockStop ?? p.stop;
    return {
      id: p.id, coin: p.asset, side: p.side, manual: p.agent === 'operator', strategy: p.strategy, qty: p.qty, entry: p.entry_price, since: p.opened_at, now,
      stop, stopStart: p.stop, locked: dir * (stop - p.entry_price) * p.qty,
      target: p.take_profit, targetResting: x.working.some((w) => w.kind === 'target' && w.positionId === p.id), timerAt: p.time_stop_at,
      pnl: now === null ? null : dir * (now - p.entry_price) * p.qty, pnlPct: now === null ? null : dir * (now / p.entry_price - 1),
    };
  }).sort((a, b) => (b.pnl ?? 0) - (a.pnl ?? 0));
  const waiting: WaitingEntry[] = x.working.filter((w) => w.kind === 'entry').map((w) => {
    const side = w.side === 'sell' ? 'short' as const : 'long' as const;
    return { id: w.orderId, coin: w.req?.intent.asset ?? w.instrument, side, limit: w.price, now: x.price(w.instrument, side), stop: w.req?.intent.stop ?? null, target: w.req?.intent.target ?? null, expiresAt: w.expiresAt };
  });
  const p = x.trend.park, parked = p && (p.held || p.pending) ? { symbol: p.symbol, qty: p.held?.qty ?? 0, entry: p.held?.avg ?? null, value: p.value, pnl: p.unrealized, rate: p.rate, pending: p.pending } : null;
  return { asOf: x.now, stockState: x.trend.state, buysPaused: x.trend.buysPaused, stocks, parked, coins, waiting };
}
