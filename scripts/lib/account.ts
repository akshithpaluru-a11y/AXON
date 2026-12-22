// What an account trading a list of replayed trades would have made, with the bot's real limits. Shared by the research
// scripts. Before Dec 22 they multiplied (1 + risk x R) over every trade in turn, as if each trade were sized on the
// profits of trades still open beside it, and capped only the number of positions. That overstated returns (the
// live setup read +100% over two years instead of about +47%).
//
// Times are the open of the bar a thing happened in, so a trade that ends in the same bar another begins was still open
// when that one's order went in: its room and its result count from the next bar on. (Until later on Dec 22 they counted
// at once, which flattered busy mixes most: the shorts always on read +76% instead of about +51%.)
//
// Here a trade is sized on booked equity when it opens, its result is booked when it closes, and it is refused when the
// account is full: 20 open, one per coin, one position at most 15% of equity, all of them together at most 100%.
// Drawdown counts closed trades only, so the worst drop on screen, with open losses, would have been deeper.
// The live bot also stops opening trades once equity is 25% below its peak, until someone resets it. Research runs trade
// straight through that, so rules can be compared, and `halt` says when it would have stopped and with how much.
// Not modelled: the correlation caps (12 on one side, 80% together), and slots held by entries still waiting to fill. Changing bet sizes (adaptive.ts) are
// modelled only when a sizer is passed in.
export type AccountTrade = { asset: string; entryT: number; exitT: number; r: number; stopFrac: number; w?: number }; // stopFrac: (entry - stop) / entry; w: bet size, 1 = full
export type Caps = { risk: number; open: number; position: number; gross: number };
/** Bet sizes that move with results: at() is asked when a trade opens, closed() told when its result is booked. */
export type Sizer = { at: (t: AccountTrade) => number; closed: (t: AccountTrade) => void };
/** risk_policy v6, live since December. */
export const LIVE_CAPS: Caps = { risk: 0.0025, open: 20, position: 0.15, gross: 1 };

const HALT_DD = 0.25; // maxDrawdownPct in the live policy

/** One pass. `order` breaks ties between entries in the same hour. byPeriod: growth by the period a trade closed in. */
function pass(ts: AccountTrade[], caps: Caps, order: number[], period?: (t: number) => string, sizer?: Sizer) {
  const idx = ts.map((_, i) => i).sort((a, b) => ts[a].entryT - ts[b].entryT || order[a] - order[b]);
  let eq = 1, peak = 1, dd = 0, n = 0, bet = 0, halt: { t: number; ret: number } | null = null;
  const open: { t: AccountTrade; notional: number }[] = [], edges = new Map<string, { from: number; to: number }>();
  const settle = (start: number) => {
    for (;;) {
      let k = -1;
      for (let i = 0; i < open.length; i++) if (open[i].t.exitT < start && (k < 0 || open[i].t.exitT < open[k].t.exitT)) k = i;
      if (k < 0) return;
      const { t, notional } = open.splice(k, 1)[0], before = eq;
      eq += notional * t.stopFrac * t.r;
      sizer?.closed(t);
      if (period) { const p = period(t.exitT), e = edges.get(p); if (e) e.to = eq; else edges.set(p, { from: before, to: eq }); }
      peak = Math.max(peak, eq); dd = Math.max(dd, 1 - eq / peak);
      if (!halt && 1 - eq / peak > HALT_DD) halt = { t: t.exitT, ret: eq - 1 };
    }
  };
  for (const i of idx) {
    const t = ts[i];
    settle(t.entryT);
    if (open.length >= caps.open || open.some((o) => o.t.asset === t.asset)) continue;
    const w = (t.w ?? 1) * (sizer?.at(t) ?? 1), notional = eq * Math.min((caps.risk * w) / t.stopFrac, caps.position);
    if (open.reduce((s, o) => s + o.notional, 0) + notional > eq * caps.gross + 1e-12) continue;
    open.push({ t, notional }); n++; bet += w;
  }
  settle(Infinity);
  return { ret: eq - 1, dd, n, halt: halt as { t: number; ret: number } | null, bet: n ? bet / n : 0, by: new Map([...edges].map(([p, e]) => [p, e.to / e.from - 1])) };
}

/** Coins often signal in the same hour and the caps then depend on who goes first, so this runs `runs` random tie orders
 *  (fixed seed) and reports medians, with the lowest and highest return. Differences inside that range mean nothing. */
export function account(ts: AccountTrade[], caps: Caps = LIVE_CAPS, period?: (t: number) => string, runs = 21, sizer?: () => Sizer) {
  let x = 20261222;
  const rnd = () => ((x ^= x << 13, x ^= x >>> 17, x ^= x << 5) >>> 0) / 4294967296;
  const all = Array.from({ length: runs }, () => pass(ts, caps, ts.map(rnd), period, sizer?.()));
  const med = (v: number[]) => [...v].sort((a, b) => a - b)[v.length >> 1];
  const halts = all.flatMap((a) => (a.halt ? [a.halt] : [])), haltT = halts.length ? med(halts.map((h) => h.t)) : 0;
  const rets = all.map((a) => a.ret), periods = [...new Set(all.flatMap((a) => [...a.by.keys()]))].sort();
  return { ret: med(rets), lo: Math.min(...rets), hi: Math.max(...rets), dd: med(all.map((a) => a.dd)), n: med(all.map((a) => a.n)), bet: med(all.map((a) => a.bet)),
    /** the share of tie orders that would have hit the 25% stop, and the middle date and return when they did */
    halt: halts.length ? { share: halts.length / runs, t: haltT, ret: med(halts.map((h) => h.ret)) } : null,
    by: Object.fromEntries(periods.map((p) => [p, med(all.map((a) => a.by.get(p) ?? 0))])) };
}
