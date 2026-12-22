// Half bets on buys outside the ten most traded coins (volume-tilt.ts): the ranking, who gets halved, what happens when the
// bars are missing, and that a real order comes out half the size.
import { beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import type { Candle } from '../shared/types';
import { openDb, getDb } from '../server/core/db';
import { paper, type EntryRequest } from '../server/trading/paper';
import { hub } from '../server/market/hub';
import { health } from '../server/market/health';
import { getSetting, setSetting } from '../server/core/db';
import { forgetPlaces, measurePlaces, places, volumeTilt, VOLUME_TILT } from '../server/trading/volume-tilt';

const H = 3_600_000, DAY = 24 * H, MID = 20_000 * DAY; // a UTC midnight
const coins = Array.from({ length: 40 }, (_, i) => `C${i + 1}`);
/** Coin k trades (41 - k) coins an hour at $10, so C1 is the most traded and C40 the least. */
const series = (perHour: number, end = MID, n = 800): Candle[] => Array.from({ length: n }, (_, i) => ({ t: end - (n - 1 - i) * H, o: 10, h: 10, l: 10, c: 10, v: perHour }));
const hist = new Map(coins.map((c, i) => [c, series(40 - i)]));
const load = (m = hist) => (a: string, _tf: string, from: number) => (m.get(a) ?? []).filter((c) => c.t >= from);
const none = () => [] as Candle[];

beforeAll(() => { openDb(':memory:'); });
beforeEach(() => { forgetPlaces(); getDb().run("DELETE FROM settings WHERE key='volume_places_last'"); });

describe('who is most traded', () => {
  test('coins are ranked by dollars traded, not by units', () => {
    const m = new Map([['CHEAP', series(1000).map((b) => ({ ...b, c: 0.01 }))], ['DEAR', series(2)]]);
    expect(measurePlaces(MID, ['CHEAP', 'DEAR'], none, load(m)).order).toEqual(['DEAR', 'CHEAP']); // $20 an hour against $10
  });
  test('only the 720 hours up to midnight count: later trading and older trading are left out', () => {
    const late = [...series(1), ...Array.from({ length: 5 }, (_, i) => ({ t: MID + (i + 1) * H, o: 10, h: 10, l: 10, c: 10, v: 1e6 }))];
    const old = series(1).map((b, i) => (i < 80 ? { ...b, v: 1e6 } : b)); // 800 bars: the first 80 are before the window
    expect(measurePlaces(MID, ['LATE', 'OLD', 'EVEN'], none, load(new Map([['LATE', late], ['OLD', old], ['EVEN', series(2)]]))).order[0]).toBe('EVEN');
  });
  test('a coin with under 720 bars, or whose bars stopped, has no place', () => {
    const m = new Map([['NEW', series(9, MID, 700)], ['DEAD', series(9, MID - DAY)], ['OK', series(1)]]);
    expect(measurePlaces(MID, ['NEW', 'DEAD', 'OK'], none, load(m)).order).toEqual(['OK']);
  });
  test('the list changes once a day, with the midnight bar, and matches the test script', () => {
    // at 00:30 the last closed bar opened at 23:00 the day before, so yesterday's list still holds; at 01:05 the 00:00 bar is in
    expect(places(MID + 30 * 60_000, coins, none, load())!.dayT).toBe(MID - DAY);
    expect(places(MID + 65 * 60_000, coins, none, load())!.dayT).toBe(MID);
    expect(places(MID + 23 * H, coins, none, load())!.dayT).toBe(MID);
  });
});

describe('the bet', () => {
  const p = { dayT: MID, order: coins };
  test('buys: full in the top ten, half below, half for a coin with no record', () => {
    expect(volumeTilt('C1', 'buy', p)).toEqual({ mult: 1 });
    expect(volumeTilt('C10', 'buy', p)).toEqual({ mult: 1 });
    expect(volumeTilt('C11', 'buy', p).mult).toBe(0.5);
    expect(volumeTilt('C11', 'buy', p).reason).toContain('C11 is number 11 of 40 by dollars traded over 30 days');
    expect(volumeTilt('NEW', 'buy', p).reason).toContain('has no 30 days of trading on record yet');
  });
  test('shorts are never halved, and nothing is when the list is unknown', () => {
    expect(volumeTilt('C40', 'sell', p)).toEqual({ mult: 1 });
    expect(volumeTilt('C40', 'buy', null)).toEqual({ mult: 1 });
  });
  test('it can only shrink a bet', () => { expect(VOLUME_TILT.elsewhere).toBeLessThan(1); expect(VOLUME_TILT.elsewhere).toBeGreaterThan(0); });
});

describe('missing bars', () => {
  const t = MID + 5 * H;
  test('after a restart the last full list stands in, for up to three days', () => {
    expect(places(t, coins, none, load())!.order[0]).toBe('C1');
    forgetPlaces();
    expect(places(t + DAY, coins, none, none)).toMatchObject({ dayT: MID, stale: true });
    forgetPlaces();
    expect(places(t + 4 * DAY, coins, none, none)).toBeNull();
  });
  test("yesterday's list is measured again after five minutes, and a full list is kept all day", () => {
    const next = t + DAY; // MID + 1 day: its own list exists only once the bars are in
    const later = load(new Map(coins.map((c, i) => [c, series(40 - i, MID + DAY)])));
    places(t, coins, none, load()); forgetPlaces();
    expect(places(next, coins, none, none)!.stale).toBe(true);
    expect(places(next + 60_000, coins, none, later)!.stale).toBe(true);
    expect(places(next + 6 * 60_000, coins, none, later)).toMatchObject({ dayT: MID + DAY });
    expect(places(next + 3 * H, coins, none, () => { throw new Error('measured again'); })!.stale).toBeUndefined();
  });
  test('a list still loading never replaces a fuller one, on screen or on disk', () => {
    const part = load(new Map([...hist].slice(5, 38))); // C1 to C5, the most traded, have no bars yet
    places(t, coins, none, load()); forgetPlaces();
    expect(places(t + 60_000, coins, none, part)!.order[0]).toBe('C1');
    expect(getSetting<any>('volume_places_last', null).order).toHaveLength(40);
    forgetPlaces();
    expect(places(t + DAY, coins, none, part)).toMatchObject({ dayT: MID, stale: true });
    forgetPlaces(); // the saved list is too old by now: 33 coins beat nothing
    expect(places(t + 4 * DAY, coins, none, () => [])).toBeNull();
  });
  test('a history file that cannot be read counts as not measured', () => {
    const broken = () => { throw new Error('database disk image is malformed'); };
    expect(places(t, coins, none, broken)).toBeNull();
    places(t + 6 * 60_000, coins, none, load()); forgetPlaces();
    expect(places(t + 7 * 60_000, coins, none, broken)!.order[0]).toBe('C1');
  });
  test('too few coins measured is not a full list', () => {
    const few = new Map([...hist].slice(20)); // only the 20 least traded have bars: they must not become "the most traded"
    expect(places(t, coins, none, load(few))).toBeNull();
  });
});

describe('a real paper order', () => {
  let n = 0;
  const order = async (asset: string, side: 'buy' | 'sell', operator = false) => {
    const id = `coinbase:${asset}-USD`, now = Date.now(), px = side === 'buy' ? 99.99 : 100.01;
    const level = (p: number) => Array.from({ length: 5 }, (_, i) => ({ p: +(p + (p > 100 ? i : -i) * 0.01).toFixed(2), s: 5_000 }));
    hub.books.set(id, { instrumentId: id, bids: level(99.99), asks: level(100.01), ts: now, valid: true } as any);
    const req: EntryRequest = { intent: { clientOrderId: `ax-tilt-${++n}`, instrumentId: id, asset, side, purpose: 'entry', refPrice: px, orderType: 'limit', limitPrice: px,
      stop: side === 'buy' ? 95 : 105, target: side === 'buy' ? 130 : 90, strategyId: 'breakout_week@1.0.1', createdAt: now, mode: 'paper' }, agent: 'test', confidence: 0.6, rationale: 'tilt test',
      evidence: [], invalidation: 'stop', timeStopAt: now + H, strategyApproved: true, correlations: {}, ...(operator ? { operator: { riskPct: paper.policy.riskPerTradePct } } : {}) } as EntryRequest;
    const { orderId, decision } = await paper.submitEntry(req);
    expect(decision.approved ? '' : JSON.stringify((decision.checks as any[]).filter((c) => !c.pass))).toBe('');
    return { qty: decision.qty, note: (decision.checks as any[]).find((c) => c.name === 'adaptive_size')?.detail as string | undefined, orderId };
  };
  test('a buy outside the top ten is half the size of one inside it; shorts and operator trades are not touched', async () => {
    paper.init(); paper.policy = { ...paper.policy, maxOpenPositions: 20 }; const h = health('coinbase'); h.up(); h.message();
    const top = ['TA', 'TB', ...Array.from({ length: 8 }, (_, i) => `X${i}`)];
    const today = Math.floor((Math.floor(Date.now() / H) * H - H) / DAY) * DAY;
    setSetting('volume_places_last', { dayT: today, order: [...top, 'TC', 'TD', 'TE'] }); forgetPlaces();
    const full = await order('TA', 'buy'), half = await order('TC', 'buy');
    expect(half.qty / full.qty).toBeCloseTo(0.5, 3);
    expect(half.note).toContain('50% of normal'); expect(half.note).toContain('TC is number 11 of 13');
    expect(full.note).toContain('100% of normal'); expect(full.note).not.toContain('half bet');
    expect((await order('TD', 'sell')).qty / full.qty).toBeCloseTo(1, 2);
    expect((await order('TE', 'buy', true)).qty / full.qty).toBeCloseTo(1, 2);
    // the half is taken from the strategy's own moving bet, not used instead of it
    setSetting('adaptive_size', { breakout_week: 0.5 });
    expect((await order('X0', 'buy')).note).toContain('50% of normal');
    const quarter = await order('TF', 'buy');
    expect(quarter.note).toContain('25% of normal'); expect(quarter.qty / full.qty).toBeCloseTo(0.25, 2);
  });
});
