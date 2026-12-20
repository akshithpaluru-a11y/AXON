// Same-day SPY option replay for scripts/options-test.ts: the day-trade rules as signals on 5-minute bar boundaries,
// and pricing a signal with the option's real 5-minute trade bars. Pure apart from a small per-day bar cache.
import { nyMinute, type Bar, type Day, type Raw } from './intraday';

export type OptDay = { lo: number; hi: number; bars: Record<string, Raw[]> };
export type OBar = { m: number; o: number; c: number; v: number };

/** OCC symbol, e.g. SPY240614C00540000. */
export const occ = (d: string, cp: 'C' | 'P', k: number) =>
  `SPY${d.slice(2, 4)}${d.slice(5, 7)}${d.slice(8, 10)}${cp}${String(Math.round(k * 1000)).padStart(8, '0')}`;

// ---- rules: signals on 5-minute bar boundaries --------------------------------------------------------------------------
/** Trade at the open of the bar starting at minute inM; out at the open of the bar at outM, or at the close if null. */
export type Sig = { side: 1 | -1; inM: number; outM: number | null };
export type Rule = (day: Day, prevClose: number) => Sig[];

const orb = (longOnly: boolean): Rule => ({ bars }) => {
  const first = bars.filter((b) => b.m < 600);
  if (first.length < 6) return [];
  const hi = Math.max(...first.map((b) => b.h)), lo = Math.min(...first.map((b) => b.l));
  for (let i = first.length; i < bars.length - 1; i++) {
    const side = bars[i].c > hi ? 1 : bars[i].c < lo && !longOnly ? -1 : 0;
    if (!side) continue;
    for (let j = i + 1; j < bars.length; j++) {
      const stopped = side === 1 ? bars[j].c <= lo : bars[j].c >= hi;
      if (stopped) return [{ side, inM: bars[i + 1].m, outM: j + 1 < bars.length ? bars[j + 1].m : null }];
    }
    return [{ side, inM: bars[i + 1].m, outM: null }];
  }
  return [];
};

const momo = (longOnly: boolean): Rule => ({ bars }, pc) => {
  const at10 = bars.filter((b) => b.m < 600).pop();
  if (!at10 || at10.m !== 595 || bars.length < 12) return [];
  const r = at10.c / pc - 1;
  if (r === 0 || (longOnly && r < 0)) return [];
  return [{ side: r > 0 ? 1 : -1, inM: bars[bars.length - 6].m, outM: null }];
};

export const RULES: Record<string, Rule> = {
  open_to_close: () => [{ side: 1, inM: 570, outM: null }],
  orb30: orb(false),
  orb30_long: orb(true),
  momo_last30: momo(false),
  momo_last30_long: momo(true),
  vwap_trend: ({ bars }) => {
    const sigs: Sig[] = []; let pv = 0, vol = 0, inM: number | null = null;
    for (let i = 0; i < bars.length - 1; i++) {
      pv += bars[i].vw * bars[i].v; vol += bars[i].v;
      if (bars[i].m < 595 || !vol) continue;
      const want = bars[i].c > pv / vol;
      if (want && inM == null) inM = bars[i + 1].m;
      else if (!want && inM != null) { sigs.push({ side: 1, inM, outM: bars[i + 1].m }); inM = null; }
    }
    if (inM != null) sigs.push({ side: 1, inM, outM: null });
    return sigs;
  },
  gap_fade: ({ bars }, pc) => (bars[0].o / pc - 1 <= -0.005 ? [{ side: 1, inM: 570, outM: null }] : []),
};

// ---- pricing ---------------------------------------------------------------------------------------------------------
const optCache = new WeakMap<OptDay, Map<string, OBar[]>>();
/** One contract's bars that day in New York minutes, sorted (cached per day's data). */
export function optBars(od: OptDay, sym: string): OBar[] {
  let day = optCache.get(od);
  if (!day) { day = new Map(); optCache.set(od, day); }
  let xs = day.get(sym);
  if (!xs) { xs = (od.bars[sym] ?? []).map(([t, o, , , c, v]) => ({ m: nyMinute(t * 1000).m, o, c, v })).sort((a, b) => a.m - b.m); day.set(sym, xs); }
  return xs;
}
const barAt = (bars: Bar[], m: number) => bars.find((b) => b.m === m);
const at = (ob: OBar[], m: number) => ob.find((b) => b.m >= m && b.m <= m + 10);

export type Trade = { d: string; side: 1 | -1; k: number; s: number; sOut: number; pin: number; pout: number; settled: boolean; inM: number; outM: number | null };

/** One signal priced as a same-day option, or null when no option traded near the entry. */
export function price(day: Day, od: OptDay, sig: Sig, otm: number, closeM: number): Trade | null {
  const ub = barAt(day.bars, sig.inM);
  if (!ub) return null;
  const s = ub.o, sOut = sig.outM != null ? (barAt(day.bars, sig.outM)?.o ?? NaN) : day.bars[day.bars.length - 1].c;
  if (!Number.isFinite(sOut)) return null;
  const k = Math.round(s) + sig.side * otm;
  const ob = optBars(od, occ(day.d, sig.side === 1 ? 'C' : 'P', k));
  const inBar = at(ob, sig.inM);
  if (!inBar) return null;
  let pout: number, settled = false;
  if (sig.outM != null) {
    const b = at(ob, sig.outM) ?? [...ob].reverse().find((x) => x.m < sig.outM!);
    if (!b) return null;
    pout = b === at(ob, sig.outM) ? b.o : b.c;
  } else {
    const last = ob[ob.length - 1];
    if (last.m >= closeM - 10) pout = last.c;
    else { pout = Math.max(0, sig.side * (sOut - k)); settled = true; }
  }
  return { d: day.d, side: sig.side, k, s, sOut, pin: inBar.o, pout, settled, inM: sig.inM, outM: sig.outM };
}

export const optRet = (t: Trade, c: number) => Math.max(0, t.pout - c) / (t.pin + c) - 1;
export const shareRet = (t: Trade, c: number) => (t.side === 1 ? (t.sOut * (1 - c)) / (t.s * (1 + c)) : (t.s * (1 - c)) / (t.sOut * (1 + c))) - 1;

