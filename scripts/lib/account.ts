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
// Not modelled: the correlation caps, changing bet sizes, and slots held by entries still waiting to fill.
export type AccountTrade = { asset: string; entryT: number; exitT: number; r: number; stopFrac: number; w?: number }; // stopFrac: (entry - stop) / entry; w: bet size, 1 = full
export type Caps = { risk: number; open: number; position: number; gross: number };
/** risk_policy v6, live since December. */
export const LIVE_CAPS: Caps = { risk: 0.0025, open: 20, position: 0.15, gross: 1 };

/** One pass. `order` breaks ties between entries in the same hour. byPeriod: growth by the period a trade closed in. */
function pass(ts: AccountTrade[], caps: Caps, order: number[], period?: (t: number) => string) {
  const idx = ts.map((_, i) => i).sort((a, b) => ts[a].entryT - ts[b].entryT || order[a] - order[b]);
  let eq = 1, peak = 1, dd = 0, n = 0;
  const open: { t: AccountTrade; notional: number }[] = [], edges = new Map<string, { from: number; to: number }>();
  const settle = (start: number) => {
    for (;;) {
      let k = -1;
      for (let i = 0; i < open.length; i++) if (open[i].t.exitT < start && (k < 0 || open[i].t.exitT < open[k].t.exitT)) k = i;
      if (k < 0) return;
      const { t, notional } = open.splice(k, 1)[0], before = eq;
      eq += notional * t.stopFrac * t.r;
      if (period) { const p = period(t.exitT), e = edges.get(p); if (e) e.to = eq; else edges.set(p, { from: before, to: eq }); }
      peak = Math.max(peak, eq); dd = Math.max(dd, 1 - eq / peak);
    }
  };
  for (const i of idx) {
    const t = ts[i];
    settle(t.entryT);
    if (open.length >= caps.open || open.some((o) => o.t.asset === t.asset)) continue;
    const notional = eq * Math.min((caps.risk * (t.w ?? 1)) / t.stopFrac, caps.position);
    if (open.reduce((s, o) => s + o.notional, 0) + notional > eq * caps.gross + 1e-12) continue;
    open.push({ t, notional }); n++;
  }
  settle(Infinity);
  return { ret: eq - 1, dd, n, by: new Map([...edges].map(([p, e]) => [p, e.to / e.from - 1])) };
}

/** Coins often signal in the same hour and the caps then depend on who goes first, so this runs `runs` random tie orders
 *  (fixed seed) and reports medians, with the lowest and highest return. Differences inside that range mean nothing. */
export function account(ts: AccountTrade[], caps: Caps = LIVE_CAPS, period?: (t: number) => string, runs = 21) {
  let x = 20261222;
  const rnd = () => ((x ^= x << 13, x ^= x >>> 17, x ^= x << 5) >>> 0) / 4294967296;
  const all = Array.from({ length: runs }, () => pass(ts, caps, ts.map(rnd), period));
  const med = (v: number[]) => [...v].sort((a, b) => a - b)[v.length >> 1];
  const rets = all.map((a) => a.ret), periods = [...new Set(all.flatMap((a) => [...a.by.keys()]))].sort();
  return { ret: med(rets), lo: Math.min(...rets), hi: Math.max(...rets), dd: med(all.map((a) => a.dd)), n: med(all.map((a) => a.n)),
    by: Object.fromEntries(periods.map((p) => [p, med(all.map((a) => a.by.get(p) ?? 0))])) };
}
