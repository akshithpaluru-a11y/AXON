// The time-exit rule (shared/timeexit.ts) and that the backtester, the shadow tracker and its database copy apply it
// identically. The live paper engine's side is in paper-lifecycle.test.ts.
import { beforeAll, describe, expect, test } from 'bun:test';
import type { Candle } from '../shared/types';
import { afterTimeStop, CLOSE_AT_TIME, type TimeExit } from '../shared/timeexit';
import { newShadow, stepShadow, type ShadowCosts } from '../shared/shadow';
import { backtest, DEFAULT_BT } from '../server/trading/backtest';
import { TIME_EXIT, ROUND_TRIP_COST } from '../server/trading/exec-config';
import type { StrategyDef } from '../server/trading/strategies';
import { openDb, getDb } from '../server/core/db';
import { openShadow, advanceShadows, SHADOW_COSTS } from '../server/trading/shadow';

const LOCK: TimeExit = { mode: 'lock', cap: 3, lockFrac: 0.5, pad: 0.002 };
const at = (o: Partial<Parameters<typeof afterTimeStop>[1]>) => ({ short: false, entry: 100, stop: 95, price: 100, held: 10, maxHold: 10, pad: 0.002, ...o });

describe('afterTimeStop', () => {
  test('nothing happens before the hold time is up', () => {
    expect(afterTimeStop(LOCK, at({ held: 9, price: 90 }))).toEqual({ close: false, stop: 95 });
  });
  test('close mode exits every trade at the timer, winner or not', () => {
    expect(afterTimeStop(CLOSE_AT_TIME, at({ price: 110 }))).toEqual({ close: true });
  });
  test('lock: a losing or flat trade (up no more than one round-trip cost) exits', () => {
    expect(afterTimeStop(LOCK, at({ price: 99 })).close).toBe(true);
    expect(afterTimeStop(LOCK, at({ price: 100.19 })).close).toBe(true); // +0.19%, inside the 0.2% pad
  });
  test('lock: a winner stays open with the stop at half the gain, never below break-even after costs', () => {
    expect(afterTimeStop(LOCK, at({ price: 104 }))).toEqual({ close: false, stop: 102 });
    expect(afterTimeStop(LOCK, at({ price: 100.3 }))).toEqual({ close: false, stop: 100.2 }); // half of 0.3 < pad
    expect(afterTimeStop(LOCK, at({ short: true, stop: 105, price: 96 }))).toEqual({ close: false, stop: 98 });
  });
  test('lock: the stop only ratchets toward profit', () => {
    expect(afterTimeStop(LOCK, at({ stop: 102, price: 103 }))).toEqual({ close: false, stop: 102 });
    expect(afterTimeStop(LOCK, at({ short: true, stop: 98, price: 97 }))).toEqual({ close: false, stop: 98 });
  });
  test('every mode exits at cap times the hold time', () => {
    for (const mode of ['keep', 'lock', 'hold'] as const) expect(afterTimeStop({ ...LOCK, mode }, at({ held: 30, price: 110 })).close).toBe(true);
  });
  test('keep leaves a winner its stop; hold keeps even a loser until the cap', () => {
    expect(afterTimeStop({ ...LOCK, mode: 'keep' }, at({ price: 104 }))).toEqual({ close: false, stop: 95 });
    expect(afterTimeStop({ ...LOCK, mode: 'hold' }, at({ price: 97 }))).toEqual({ close: false, stop: 95 });
  });
  test("AXON's rule locks half the gain past the timer, padded by the venue's round-trip cost", () => {
    expect(TIME_EXIT).toEqual({ mode: 'lock', cap: 3, lockFrac: 0.5, pad: ROUND_TRIP_COST });
    expect(DEFAULT_BT.timeExit).toBe(TIME_EXIT);
    expect(SHADOW_COSTS.timeExit).toBe(TIME_EXIT);
  });
});

// One long signal at bar 59 (ref 100, stop 95, target 120, hold 3 bars) on a path that climbs for 5 bars past the fill,
// then falls back through the locked stop.
const M5 = 300_000;
const bar = (i: number, o: number, h: number, l: number, c: number): Candle => ({ t: i * M5, o, h, l, c, v: 10 });
const path = (): Candle[] => [
  ...Array.from({ length: 60 }, (_, i) => bar(i, 100, 100.1, 99.9, 100)),
  bar(60, 100, 100.5, 99.8, 100.4), bar(61, 100.4, 101.2, 100.3, 101), bar(62, 101, 102.2, 100.9, 102), bar(63, 102, 103.2, 101.9, 103),
  bar(64, 103, 104.2, 102.9, 104), bar(65, 103.5, 103.6, 101.5, 101.8), bar(66, 101.8, 102, 101.5, 101.9),
];
const SIG = { direction: 'long' as const, ref: 100, stop: 95, target: 120, maxBars: 3, barTime: 59 * M5, rationale: '', evidence: [] };
const once = { id: 'once', version: '1', name: 'once', tf: '5m', regimes: [], direction: 'long', defaults: {}, grid: {}, minBars: 50, description: '',
  evaluate: (w: Candle[]) => (w.at(-1)!.t === SIG.barTime ? SIG : null) } as unknown as StrategyDef;
const COSTS: ShadowCosts = { style: 'market', makerFee: 0.0002, takerFee: 0.0005, slippageBps: 3, borrowPer4h: 0, ttlBars: 1 };
const cfg = (timeExit: TimeExit) => ({ ...DEFAULT_BT, orderStyle: 'market' as const, makerFeeRate: 0.0002, feeRate: 0.0005, slippageBps: 3, timeExit });
const shadow = (timeExit: TimeExit) => path().slice(60).reduce((s, b) => stepShadow(s, b, { ...COSTS, timeExit }), newShadow(SIG));

describe('backtester and shadow apply the rule identically', () => {
  test('lock: past the timer the stop ratchets each bar, and the fall back through it exits in profit', () => {
    const entry = 100 * 1.0003;
    const bt = backtest(path(), once, {}, cfg(LOCK)).trades;
    expect(bt).toHaveLength(1);
    expect(bt[0].reason).toBe('profit_lock');
    const lock = entry + 0.5 * (104 - entry); // set at bar 64's close, hit by bar 65's low
    expect(bt[0].exit).toBeCloseTo(lock * (1 - 0.0003), 9);
    expect(bt[0].pnl).toBeGreaterThan(0);
    const sh = shadow(LOCK);
    expect(sh.exitReason).toBe('profit_lock');
    expect(sh.exit).toBeCloseTo(bt[0].exit, 9);
    expect(sh.ret).toBeCloseTo(bt[0].ret, 9);
    expect(sh.stop).toBe(95);
    expect(sh.rMult).toBeCloseTo(sh.ret! / ((entry - 95) / entry), 9); // R is measured against the initial stop
  });
  test('close: the old rule exits at the close of the bar where the hold time runs out', () => {
    const bt = backtest(path(), once, {}, cfg(CLOSE_AT_TIME)).trades;
    expect(bt[0].reason).toBe('time_stop');
    expect(bt[0].exit).toBeCloseTo(103 * (1 - 0.0003), 9);
    const sh = shadow(CLOSE_AT_TIME);
    expect(sh.exitReason).toBe('time_stop');
    expect(sh.exit).toBeCloseTo(bt[0].exit, 9);
  });
});

describe('shadow tracker keeps the ratcheted stop between updates', () => {
  beforeAll(() => { openDb(':memory:'); });
  test('lock_stop is saved after one batch of bars and used by the next', () => {
    const id = openShadow({ strategy: 'once@1', strategyId: 'once', stage: 'research', instrument: 'coinbase:TEX-USD', asset: 'TEX', tf: '5m', sig: SIG })!;
    const bars = path();
    const row = () => getDb().query('SELECT * FROM shadow_trades WHERE id=?').get(id) as any;
    advanceShadows('TEX', '5m', bars.slice(60, 64)); // through bar 63: hold time up while winning
    expect(row().status).toBe('open');
    const entry = row().entry as number;
    expect(row().lock_stop).toBeCloseTo(entry + 0.5 * (103 - entry), 9);
    advanceShadows('TEX', '5m', bars.slice(60)); // already-seen bars are skipped; bar 64 ratchets, bar 65 exits
    expect(row().status).toBe('closed');
    expect(row().exit_reason).toBe('profit_lock');
    expect(row().ret).toBeGreaterThan(0);
  });
});
