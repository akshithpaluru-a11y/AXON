// Every shadow trade is also costed as a perpetual future: same fills and exits, futures fees, no borrow fee, funding.
import { beforeAll, describe, expect, test } from 'bun:test';
import type { Candle } from '../shared/types';
import { newShadow, stepShadow, futuresReturn, type ShadowCosts } from '../shared/shadow';
import { openDb, getDb } from '../server/core/db';
import { openShadow, advanceShadows, fundingSum, FUTURES_COSTS, SHADOW_COSTS, shadowStats } from '../server/trading/shadow';
import { perpHistory } from '../server/adapters/krakenfut';
import { perpFor } from '../server/core/registry';

const M5 = 300_000, H = 3_600_000;
const LIMIT: ShadowCosts = { style: 'limit', makerFee: 0.0015, takerFee: 0.0025, slippageBps: 3, borrowPer4h: 0.0002, ttlBars: 1 };
const bar = (i: number, o: number, h: number, l: number, c: number): Candle => ({ t: i * M5, o, h, l, c, v: 10 });
const run = (sig: Parameters<typeof newShadow>[0], bs: Candle[]) => bs.reduce((s, b) => stepShadow(s, b, LIMIT), newShadow(sig));
const long = { direction: 'long' as const, ref: 100, stop: 98, target: 104, maxBars: 5 };
const short = { direction: 'short' as const, ref: 100, stop: 102, target: 96, maxBars: 5 };

describe('futuresReturn', () => {
  test('with spot fees and no funding it reproduces the spot result (longs) or the spot result minus borrow (shorts)', () => {
    const spotFees = { makerFee: LIMIT.makerFee, takerFee: LIMIT.takerFee };
    const win = run(long, [bar(1, 100.5, 101, 99.5, 100.2), bar(2, 100.2, 104.5, 100, 104)]); // maker in, target maker out
    expect(futuresReturn(win, 'limit', spotFees, 0)!.ret).toBeCloseTo(win.ret!, 12);
    const stopped = run(long, [bar(1, 100.5, 101, 99.5, 100.2), bar(2, 100.2, 100.3, 97, 97.5)]); // stop: taker out
    expect(futuresReturn(stopped, 'limit', spotFees, 0)!.ret).toBeCloseTo(stopped.ret!, 12);
    const sh = run(short, [bar(1, 99.5, 100.5, 99, 99.8), bar(2, 99.8, 100, 95.5, 96)]);
    expect(futuresReturn(sh, 'limit', spotFees, 0)!.ret).toBeCloseTo(sh.ret! + LIMIT.borrowPer4h, 12);
  });
  test('futures fees are what remain; positive funding costs longs and pays shorts', () => {
    const win = run(long, [bar(1, 100.5, 101, 99.5, 100.2), bar(2, 100.2, 104.5, 100, 104)]);
    const fut = { makerFee: 0.0002, takerFee: 0.0005 };
    expect(futuresReturn(win, 'limit', fut, 0)!.ret).toBeCloseTo(0.04 - 0.0002 - 0.0002 * 1.04, 12);
    expect(futuresReturn(win, 'limit', fut, 0.001)!.ret).toBeCloseTo(0.04 - 0.0002 - 0.0002 * 1.04 - 0.001, 12);
    const sh = run(short, [bar(1, 99.5, 100.5, 99, 99.8), bar(2, 99.8, 100, 95.5, 96)]);
    expect(futuresReturn(sh, 'limit', fut, 0.001)!.ret).toBeCloseTo(futuresReturn(sh, 'limit', fut, 0)!.ret + 0.001, 12);
    expect(futuresReturn(newShadow(long), 'limit', fut, 0)).toBeNull(); // not closed yet
  });
});

describe('fundingSum', () => {
  test('adds the rate in force at each hour boundary the position spans', () => {
    const id = perpFor('BTC')!.id;
    perpHistory.set(id, [{ t: 10 * H - 60_000, oi: 0, funding: 0.00001, mark: 0, basis: 0 }, { t: 11 * H + 60_000, oi: 0, funding: 0.00003, mark: 0, basis: 0 }]);
    // open 10:30 -> 12:10 spans 11:00 (rate 0.00001, set before 11:00) and 12:00 (rate 0.00003)
    const f = fundingSum('BTC', 10.5 * H, 12 * H + 600_000);
    expect(f.known).toBe(true);
    expect(f.sum).toBeCloseTo(0.00004, 12);
    expect(fundingSum('BTC', 10.1 * H, 10.9 * H).sum).toBe(0); // no boundary crossed
    perpHistory.delete(id);
  });
});

describe('live shadows store both results', () => {
  beforeAll(() => { openDb(':memory:'); });
  test('a closed shadow has its futures result next to the spot one, and stats report both', () => {
    const sig = { direction: 'long' as const, ref: 100, stop: 98, target: 104, maxBars: 5, rationale: '', evidence: [], barTime: 0 };
    openShadow({ strategy: 'f@1', strategyId: 'f', stage: 'research', instrument: 'coinbase:SOL-USD', asset: 'SOL', tf: '5m', sig });
    advanceShadows('SOL', '5m', [bar(1, 100.5, 101, 99.5, 100.2), bar(2, 100.2, 104.5, 100, 104)]);
    const r = getDb().query("SELECT ret, ret_fut, status FROM shadow_trades WHERE strategy_id='f'").get() as { ret: number; ret_fut: number; status: string };
    expect(r.status).toBe('closed');
    expect(r.ret_fut).toBeCloseTo(0.04 - FUTURES_COSTS.makerFee - FUTURES_COSTS.makerFee * 1.04, 12);
    expect(r.ret_fut).toBeGreaterThan(r.ret); // cheaper fees
    expect(SHADOW_COSTS.style).toBe('limit');
    const all = shadowStats(30);
    const st = all.byStrategy.find((x: any) => x.id === 'f')!;
    expect(all.venue).toBe('futures'); // AXON trades futures, so the futures result is the one that counts...
    expect(st.closed).toBe(1);
    expect(st.avgRet).toBeCloseTo(r.ret_fut, 12);
    expect(st.other.avgRet).toBeCloseTo(r.ret, 12); // ...and spot is shown for comparison
    expect(all.otherCosts.makerFee).toBe(SHADOW_COSTS.makerFee);
  });
});
