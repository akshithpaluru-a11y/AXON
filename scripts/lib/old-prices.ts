// Hourly prices for the research scripts that look past the bot's own two years: AXON's coins (data/history.db from Dec 17 2024,
// data/history-old.db before) and 40 others (all in history-old.db). See scripts/old-years-test.ts for how to fetch them.
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import type { Candle } from '../../shared/types';
import { HISTORY_COINS } from '../../server/trading/history';

const H = 3_600_000, DAY = 24 * H;
/** The 40 most traded Coinbase USD coins of June 2021 that AXON does not trade, whatever became of them (16 were dropped). */
export const OTHERS = 'MATIC,AMP,FIL,ETC,GRT,CGLD,EOS,ANKR,YFI,NU,SUSHI,MKR,KNC,XTZ,SKL,COMP,RLC,CTSI,SNX,OMG,OGN,NKN,GTC,MIR,REN,ZRX,LRC,STORJ,1INCH,UMA,MLN,FORTH,ENJ,MANA,NMR,BAND,OXT,TRB,DASH,BAT'.split(',');
/** history.db begins here; older prices are in history-old.db */
export const SPLIT = Date.UTC(2024, 11, 17);
const open = (f: string) => { const db = new Database(join(import.meta.dir, '..', '..', 'data', f), { readonly: true }); db.exec('PRAGMA busy_timeout=15000'); return db; };

/** Splits a coin at gaps of over a week (XRP was off Coinbase from 2021 to 2023: it starts afresh when it returns), and drops
 *  the one or two bars Coinbase opens a new listing with, which are really that whole week's or month's candle. */
export function segments(rows: Candle[], minBars = 1300): Candle[][] {
  const out: Candle[][] = []; let s = 0;
  for (let i = 1; i <= rows.length; i++) if (i === rows.length || rows[i].t - rows[i - 1].t > 7 * DAY) {
    while (i - s > 1 && rows[s + 1].t - rows[s].t >= 12 * H) s++;
    if (i - s > minBars) out.push(rows.slice(s, i));
    s = i;
  }
  return out;
}
/** Hourly bars of the named coins in [from, to), joined across the two files. */
export function oldPrices(names: string[], from = 0, to = Infinity): Map<string, Candle[]> {
  const a = open('history-old.db'), b = open('history.db'), out = new Map<string, Candle[]>();
  const get = (db: Database, x: string, lo: number, hi: number) => (db.query("SELECT t,o,h,l,c,v FROM bars WHERE asset=? AND tf='1h' AND t>=? AND t<? ORDER BY t").all(x, lo, Math.min(hi, 9e15)) as Candle[]);
  for (const x of names) {
    const mine = HISTORY_COINS.includes(x);
    const rows = [...get(a, x, from, mine ? Math.min(to, SPLIT) : to), ...(mine && to > SPLIT ? get(b, x, Math.max(from, SPLIT), to) : [])];
    if (rows.length) out.set(x, rows.filter((r) => r.c > 0).map((r) => ({ ...r, complete: true })));
  }
  a.close(); b.close(); return out;
}

/** Binance's tokenized US stocks (NVDAB, MSTRB...): every name ending in B first quoted since June 2026. SHIB, BNB and ARB are older. */
export const isStock = (asset: string, firstDay: number | null) => asset.endsWith('B') && (firstDay ?? 0) >= Date.UTC(2026, 5, 1);
/** A coin re-issued at another scale (COCOS 1:1000) comes back after a short halt at a price unlike the old one: a new coin, as far as a chart goes. */
export function unsplit(rows: Candle[], barMs: number): Candle[][] {
  const out: Candle[][] = []; let s = 0;
  for (let i = 1; i <= rows.length; i++) if (i === rows.length || (rows[i].t - rows[i - 1].t >= 3 * barMs && (rows[i].o > 2.5 * rows[i - 1].c || rows[i].o < 0.4 * rows[i - 1].c))) { out.push(rows.slice(s, i)); s = i; }
  return out;
}
export type Fair = { daily: Map<string, Candle[]>; hourly: (asset: string) => Candle[]; /** place by dollars traded over 30 days, 1 = most, as known at time t */ place: (asset: string, t: number) => number };
/** The no-hindsight list (scripts/fetch-fair.ts): every coin quoted in USDT on Binance, dead ones included. */
export function fairPrices(from: number, to: number): Fair {
  const db = open('history-binance.db'), daily = new Map<string, Candle[]>(), byDay = new Map<number, [string, number][]>();
  for (const { asset } of db.query("SELECT DISTINCT asset FROM bars WHERE tf='1d'").all() as { asset: string }[]) {
    const r = db.query("SELECT t,o,h,l,c,v FROM bars WHERE asset=? AND tf='1d' ORDER BY t").all(asset) as Candle[];
    if (isStock(asset, r[0].t) || asset === 'RWUSD' || asset === 'KGST') continue;
    daily.set(asset, r); let s = 0, j = 0;
    r.forEach((b, i) => { s += b.c * b.v; while (r[j].t <= b.t - 30 * DAY) s -= r[j].c * r[j++].v; if (i >= 29) { const v = byDay.get(b.t); if (v) v.push([asset, s]); else byDay.set(b.t, [[asset, s]]); } });
  }
  const places = new Map([...byDay].map(([t, v]) => [t, new Map(v.sort((a, b) => b[1] - a[1]).map(([x], i) => [x, i + 1]))]));
  // a day's bar closes at the next midnight, so an hour uses the day before its own
  return { daily, place: (asset, t) => places.get(Math.floor(t / DAY) * DAY - DAY)?.get(asset) ?? Infinity,
    hourly: (asset) => (db.query("SELECT t,o,h,l,c,v FROM bars WHERE asset=? AND tf='1h' AND t>=? AND t<? ORDER BY t").all(asset, from, to) as Candle[]).map((r) => ({ ...r, complete: true })) };
}
