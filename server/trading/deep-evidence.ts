// Deep evidence: every strategy replayed over the long history (a year of 5m/15m bars, two years of 1h; history.ts) at
// the venue's costs, with the exact live signal code, cost floor and time-exit rule. The 21-day shadow record and the
// 30-120 day research cache are too short to tell skill from luck; this is the slow, careful check.
//   - the span is split into two halves by time: a strategy has to make money in both, not just on average;
//   - every strategy is compared with a random-timing control: entries at random bars, as often as the strategy enters,
//     in the same direction with the same stop, target and hold geometry. Both years were a bear market, so shorting
//     anything at random made money; an edge is what a strategy makes beyond that control.
//   - the same trades are judged a second time with the market pause on (market-gate.ts: longs only in a healthy market,
//     shorts only in a weak one), because that is how they trade. Only the trade review uses this one (review.ts), to
//     decide how many trades it takes to retire a strategy; promotion still needs the whole record.
// Heavy (minutes of CPU per strategy), so scripts/deep-evidence.ts runs it in child processes and writes
// data/deep-evidence.json; the live server only reads that file (A08 refreshes it daily).
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Candle } from '../../shared/types';
import { backtest, DEFAULT_BT, WINDOW, type BtConfig, type BtTrade, type SignalCache } from './backtest';
import type { StrategyDef } from './strategies';
import { HISTORY_COINS, loadHistory } from './history';
import { MARKET_GATE } from './market-gate';
import { tfMs } from '../../shared/timeframes';

export const DEEP_FILE = process.env.AXON_DEEP_FILE ?? join(import.meta.dir, '..', '..', 'data', 'deep-evidence.json');
/** robust: both halves earn at least minAvgR per trade, beat the random control in both halves, profit factor overall at
 *  least minPf, and make money on at least minPositiveCoins coins. negative: both halves lose. thin: a half has fewer
 *  than minTradesPerHalf trades. Anything else is mixed. */
export const DEEP_RULES = { minTradesPerHalf: 60, minAvgR: 0.03, minPf: 1.1, minPositiveCoins: 8, controlSeeds: 3 };

export interface Stats { n: number; avgR: number; pf: number | null; win: number; sumR: number }
export type Verdict = 'robust' | 'mixed' | 'negative' | 'thin';
export interface DeepResult {
  id: string; tf: string; params: Record<string, number>; coins: number; from: number; to: number; mid: number;
  all: Stats; halves: [Stats, Stats]; control: [Stats, Stats]; edge: [number, number]; positiveCoins: number;
  byCoin: Record<string, { n: number; sumR: number }>; exits: Record<string, number>;
  verdict: Verdict; reason: string; secs: number;
  /** the same test on the trades the market pause lets through; missing on results from before Dec 28 2026 */
  gated?: { all: Stats; halves: [Stats, Stats]; edge: [number, number]; positiveCoins: number; verdict: Verdict; reason: string };
}
/** ts: when the file was last written (a full run or a --only re-check). fullTs: when the last full run finished, the
 *  one that also tops up data/history.db; the daily refresh keys off it, so re-checks never postpone the top-up. */
export interface DeepFile { ts: number; fullTs?: number; venue: string; costs: Record<string, number | string>; rules: typeof DEEP_RULES; results: Record<string, DeepResult> }

export function stats(rs: number[]): Stats {
  let gw = 0, gl = 0, win = 0, sum = 0;
  for (const r of rs) { sum += r; if (r > 0) { gw += r; win++; } else gl -= r; }
  return { n: rs.length, avgR: rs.length ? sum / rs.length : 0, pf: gl > 0 ? gw / gl : gw > 0 ? Infinity : null, win: rs.length ? win / rs.length : 0, sumR: sum };
}
const rOf = (t: BtTrade) => (t.risk && t.risk > 0 ? t.pnl / t.risk : 0);

/** Deterministic PRNG (mulberry32), so a control is reproducible run to run. */
function rng(seed: number) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}
const hash = (s: string) => { let h = 2166136261; for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619); return h >>> 0; };

/** Random-timing twin of a strategy's signals on one coin: as many entries, at random bars, each copying the direction,
 *  stop and target distances and hold time of a randomly picked real signal. */
export function controlSignals(bars: Candle[], sigs: SignalCache, from: number, seed: number): SignalCache {
  const real = [] as NonNullable<SignalCache[number]>[];
  for (let i = from; i < bars.length; i++) { const s = sigs[i]; if (s) real.push(s); }
  const out: SignalCache = new Array(bars.length).fill(null);
  if (!real.length) return out;
  const r = rng(seed), p = real.length / Math.max(1, bars.length - from);
  for (let j = from; j < bars.length; j++) {
    if (r() >= p) continue;
    const s = real[Math.floor(r() * real.length)], ref = bars[j].c;
    out[j] = { ...s, ref, stop: ref * (s.stop / s.ref), target: ref * (s.target / s.ref), barTime: bars[j].t, evidence: [] };
  }
  return out;
}

const HOUR = 3_600_000;
/** Share of coins closing above their 50-day average, by the open time of the hourly bar; the live gate's reading. */
export function breadthHistory(series: Candle[][]): Map<number, number> {
  const N = MARKET_GATE.smaBars, seen = new Map<number, { up: number; n: number }>();
  for (const b of series) {
    let sum = 0;
    for (let i = 0; i < b.length; i++) {
      sum += b[i].c; if (i >= N) sum -= b[i - N].c;
      if (i < N - 1 || b[i].t - b[i - N + 1].t > MARKET_GATE.maxSpanMs) continue;
      const e = seen.get(b[i].t) ?? { up: 0, n: 0 };
      e.n++; if (b[i].c > sum / N) e.up++;
      seen.set(b[i].t, e);
    }
  }
  return new Map([...seen].filter(([, e]) => e.n >= MARKET_GATE.minCoins).map(([t, e]) => [t, e.up / e.n]));
}
/** The signals the market pause lets through. Bars with no reading are left out: they say nothing about either market. */
export function gateSignals(bars: Candle[], sigs: SignalCache, barMs: number, breadth: Map<number, number>): SignalCache {
  return sigs.map((s, i) => {
    if (!s) return null;
    const above = breadth.get(Math.floor((bars[i].t + barMs) / HOUR) * HOUR - HOUR); // the last hourly bar closed by then
    return above !== undefined && (s.direction === 'short') === (above < MARKET_GATE.minAbove50) ? s : null;
  });
}

/** Replay one strategy over every coin's long history. onCoin reports progress. */
export function deepEvaluate(s: StrategyDef, params: Record<string, number>, cfgIn: Partial<BtConfig> = {}, coins = HISTORY_COINS,
  load: (asset: string, tf: string) => Candle[] = loadHistory): DeepResult {
  const t0 = performance.now();
  const cfg: BtConfig = { ...DEFAULT_BT, riskPct: 0.005, maxPositionPct: 0.5, ...cfgIn };
  const sets = coins.map((a) => ({ asset: a, bars: load(a, s.tf) })).filter((x) => x.bars.length > s.minBars + 500);
  if (!sets.length) throw new Error(`no history for ${s.tf}`);
  const from = Math.min(...sets.map((x) => x.bars[0].t)), to = Math.max(...sets.map((x) => x.bars.at(-1)!.t));
  const mid = from + (to - from) / 2;
  type Trade = { t: number; r: number; asset: string; reason: string };
  const full = { trades: [] as Trade[], ctrl: [] as Trade[] }, paused = { trades: [] as Trade[], ctrl: [] as Trade[] };
  const breadth = breadthHistory(coins.map((a) => load(a, '1h')));
  const barMs = tfMs(s.tf as Parameters<typeof tfMs>[0]);
  for (const { asset, bars } of sets) {
    const replay = (into: Trade[], cache: SignalCache) => {
      for (const t of backtest(bars, s, params, cfg, 0, bars.length, cache).trades) if (t.reason !== 'end_of_data') into.push({ t: t.entryT, r: rOf(t), asset, reason: t.reason });
    };
    const sigs: SignalCache = new Array(bars.length).fill(null);
    for (let i = s.minBars; i < bars.length; i++) sigs[i] = s.evaluate(bars.slice(Math.max(0, i + 1 - WINDOW), i + 1), params);
    replay(full.trades, sigs);
    replay(paused.trades, gateSignals(bars, sigs, barMs, breadth));
    for (let k = 0; k < DEEP_RULES.controlSeeds; k++) {
      const cs = controlSignals(bars, sigs, s.minBars, hash(`${s.id}:${asset}:${k}`));
      replay(full.ctrl, cs);
      replay(paused.ctrl, gateSignals(bars, cs, barMs, breadth));
    }
  }
  const measure = ({ trades, ctrl }: typeof full) => {
    const half = (xs: Trade[], h: 0 | 1) => stats(xs.filter((x) => (x.t < mid) === (h === 0)).map((x) => x.r));
    const halves: [Stats, Stats] = [half(trades, 0), half(trades, 1)], control: [Stats, Stats] = [half(ctrl, 0), half(ctrl, 1)];
    const edge: [number, number] = [halves[0].avgR - control[0].avgR, halves[1].avgR - control[1].avgR];
    const byCoin: DeepResult['byCoin'] = {};
    for (const t of trades) { const c = (byCoin[t.asset] ??= { n: 0, sumR: 0 }); c.n++; c.sumR += t.r; }
    const all = stats(trades.map((t) => t.r)), positiveCoins = Object.values(byCoin).filter((c) => c.sumR > 0).length;
    return { halves, control, edge, byCoin, all, positiveCoins, ...judge(halves, edge, all, positiveCoins) };
  };
  const { halves, control, edge, byCoin, all, positiveCoins, verdict, reason } = measure(full);
  const g = measure(paused);
  const gated = { all: g.all, halves: g.halves, edge: g.edge, positiveCoins: g.positiveCoins, verdict: g.verdict, reason: g.reason };
  const exits: Record<string, number> = {};
  for (const t of full.trades) exits[t.reason] = (exits[t.reason] ?? 0) + 1;
  return { id: s.id, tf: s.tf, params, coins: sets.length, from, to, mid, all, halves, control, edge, positiveCoins, byCoin, exits, verdict, reason, gated,
    secs: Math.round((performance.now() - t0) / 1000) };
}

const f = (x: number) => `${x >= 0 ? '+' : ''}${x.toFixed(3)}R`;
export function judge(halves: [Stats, Stats], edge: [number, number], all: Stats, positiveCoins: number, R = DEEP_RULES): { verdict: Verdict; reason: string } {
  const [a, b] = halves;
  const desc = `halves ${f(a.avgR)} (${a.n}) / ${f(b.avgR)} (${b.n}); vs random ${f(edge[0])} / ${f(edge[1])}; PF ${all.pf == null ? '—' : all.pf.toFixed(2)}; ${positiveCoins} coins up`;
  if (a.n < R.minTradesPerHalf || b.n < R.minTradesPerHalf) return { verdict: 'thin', reason: `too few trades: ${desc}` };
  if (a.avgR < 0 && b.avgR < 0) return { verdict: 'negative', reason: `loses in both halves: ${desc}` };
  if (a.avgR >= R.minAvgR && b.avgR >= R.minAvgR && edge[0] > 0 && edge[1] > 0 && (all.pf ?? 0) >= R.minPf && positiveCoins >= R.minPositiveCoins)
    return { verdict: 'robust', reason: `makes money in both halves and beats random entries: ${desc}` };
  return { verdict: 'mixed', reason: desc };
}

// Reading the file (the live server) ----------------------------------------------------------------------------------
let cache: { mtime: number; data: DeepFile | null } = { mtime: -1, data: null };
let override: DeepFile | null | undefined;
/** Tests: serve this instead of the file (undefined goes back to the file). */
export function setDeepEvidenceOverride(d: DeepFile | null | undefined) { override = d; }
export function readDeepEvidence(): DeepFile | null {
  if (override !== undefined) return override;
  if (!existsSync(DEEP_FILE)) return null;
  try {
    const m = statSync(DEEP_FILE).mtimeMs;
    if (m !== cache.mtime) cache = { mtime: m, data: JSON.parse(readFileSync(DEEP_FILE, 'utf8')) as DeepFile };
    return cache.data;
  } catch { return null; }
}
/** The latest deep result for a strategy, or null when it has not been evaluated or research has changed one of its
 *  parameters since (the result describes different trades until the next refresh). */
export function deepResult(id: string, params?: Record<string, number> | null): DeepResult | null {
  const r = readDeepEvidence()?.results[id] ?? null;
  if (r && params && Object.entries(params).some(([k, v]) => r.params[k] !== v)) return null;
  return r;
}
/** Strategies whose deep result is missing or stale against these live parameters. */
export function staleDeep(strategies: { id: string; params?: Record<string, number> | null }[]): string[] {
  const f = readDeepEvidence();
  if (!f) return strategies.map((s) => s.id);
  return strategies.filter((s) => !deepResult(s.id, s.params)).map((s) => s.id);
}
