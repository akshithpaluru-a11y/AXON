// The market breadth gate (market-gate.ts): strategies open new longs only while at least 30% of the coins close above
// their 50-day average, and new shorts only while fewer do. Breadth is measured on the long history topped up with the bars in memory. When breadth can't be measured
// the last full reading stands in for up to a day, then the gate opens. Signals it holds back are tagged, and they
// don't count toward retiring a strategy.
import { beforeAll, describe, expect, test } from 'bun:test';
import type { Candle } from '../shared/types';
import { measureBreadth, marketBreadth, forgetBreadth, gateEntry, noMemory, resetBreadthMemory, MARKET_GATE, type Breadth, type BreadthMemory } from '../server/trading/market-gate';
import { openDb, getDb, getSetting, j } from '../server/core/db';
import { classifyCandidate, demotionStatus, DEMOTION_RULES, gateRecord } from '../server/trading/shadow';
import { VENUE } from '../server/trading/exec-config';
import { HOURLY_DEPTH, barCap } from '../server/analytics/bars';

const H = 3_600_000, DAY = 86_400_000;
const N = MARKET_GATE.smaBars;
const END = 1_000 * DAY; // open time of the last closed bar in these tests

/** n hourly bars ending at `end`, flat at 100 and then a last close of `last`. */
const series = (last: number, n = N + 10, end = END): Candle[] =>
  Array.from({ length: n }, (_, i) => { const t = end - (n - 1 - i) * H, c = i === n - 1 ? last : 100; return { t, o: c, h: c, l: c, c, v: 1 }; });

const coins = (k: number) => Array.from({ length: k }, (_, i) => `C${i}`);
/** `up` of the coins end above their average; the rest below. All bars come from "history". */
function market(total: number, up: number) {
  const hist = new Map(coins(total).map((a, i) => [a, series(i < up ? 110 : 90)]));
  return { coins: coins(total), load: (a: string, _tf: string, from: number) => (hist.get(a) ?? []).filter((c) => c.t >= from), live: () => [] as Candle[] };
}

describe('measuring breadth', () => {
  test('counts the coins whose last close is above the average of their last 1,200 hourly closes', () => {
    const m = market(20, 12);
    const b = measureBreadth(END, m.coins, m.live, m.load);
    expect(b.n).toBe(20);
    expect(b.above50).toBeCloseTo(0.6, 10);
    expect(b.up).toEqual(coins(12));
    expect(b.open).toBe(true);
  });

  test('under 30% of coins above: longs are held back, shorts may open', () => {
    const m = market(20, 5);
    const b = measureBreadth(END, m.coins, m.live, m.load);
    expect(b.above50).toBeCloseTo(0.25, 10);
    expect(b.open).toBe(false);
    const long = gateEntry('long', b);
    expect(long.ok).toBe(false);
    expect(long.reason).toBe('market_breadth: 25% of 20 coins above their 50-day average (needs 30%)');
    expect(gateEntry('short', b)).toEqual({ ok: true, reason: '25% of 20 coins above their 50-day average (shorts need under 30%)' });
  });

  test('30% or more above: shorts are held back, longs may open (Dec 22)', () => {
    for (const up of [6, 13]) { // exactly 30%, and well over
      const m = market(20, up);
      const b = measureBreadth(END, m.coins, m.live, m.load);
      expect(b.open).toBe(true);
      expect(gateEntry('long', b).ok).toBe(true);
      expect(gateEntry('short', b)).toEqual({ ok: false, reason: `market_breadth: ${up * 5}% of 20 coins above their 50-day average (shorts need under 30%)` });
    }
  });

  test('too few coins with 50 days of bars: unknown, and the gate stays open', () => {
    const m = market(9, 0);
    const b = measureBreadth(END, m.coins, m.live, m.load);
    expect(b.above50).toBeNull();
    expect(b.open).toBe(true);
    expect(gateEntry('long', b).ok).toBe(true);
    expect(gateEntry('short', b).ok).toBe(true); // nothing is known to hold a short back either
    expect(b.reason).toContain('unknown');
  });

  test('history that stops early is topped up with the bars in memory', () => {
    // history ends 200 bars before END; memory holds the last 300 (the store after a restart)
    const full = coins(12).map((_, i) => series(i < 6 ? 110 : 90));
    const load = (a: string, _tf: string, from: number) => full[Number(a.slice(1))].filter((c) => c.t >= from && c.t <= END - 200 * H);
    const live = (a: string) => full[Number(a.slice(1))].slice(-300);
    const b = measureBreadth(END, coins(12), live, load);
    expect(b.n).toBe(12);
    expect(b.above50).toBeCloseTo(0.5, 10);
    // without the bars in memory no coin has a bar near END, so nothing can be measured
    expect(measureBreadth(END, coins(12), () => [], load).n).toBe(0);
  });

  test('a hole between a stale history file and the bars in memory leaves that coin out', () => {
    const full = series(110, N + 2000);
    const load = (_a: string, _tf: string, from: number) => full.filter((c) => c.t >= from && c.t <= END - 900 * H);
    const live = () => full.slice(-300); // a 600-hour hole: 1,200 bars now span about 75 days
    expect(measureBreadth(END, ['A'], live, load).n).toBe(0);
  });

  test("a coin whose bar for this hour isn't in yet uses the hour before", () => {
    const m = market(10, 10);
    const lagging = (a: string, tf: string, from: number) => (a === 'C0' ? m.load(a, tf, from).filter((c) => c.t < END) : m.load(a, tf, from));
    const b = measureBreadth(END, m.coins, m.live, lagging);
    expect(b.n).toBe(10);
    expect(b.up).not.toContain('C0'); // its previous close (100) is not above its average
  });

  test('marketBreadth measures the last closed hour and measures again as more bars arrive', () => {
    const m = market(12, 12);
    let calls = 0;
    const load = (a: string, tf: string, from: number) => { calls++; return m.load(a, tf, from); };
    const t = END + H + 5_000; // a few seconds after the bar opening at END closed
    const a = marketBreadth(t, m.coins, m.live, load);
    expect(a.barT).toBe(END);
    expect(a.open).toBe(true);
    const before = calls;
    marketBreadth(t + 1_000, m.coins, m.live, load);
    expect(calls).toBe(before); // cached
    const one = new Map([['C0', series(110)]]);
    marketBreadth(t + 2_000, m.coins, (x) => one.get(x) ?? [], load);
    expect(calls).toBeGreaterThan(before); // C0's bar for the hour arrived in memory: measured again
  });

  test('with no history file, 1,250 hourly bars in memory are enough (as kept since Dec 17)', () => {
    const live = new Map(coins(20).map((a, i) => [a, series(i < 4 ? 110 : 90, HOURLY_DEPTH)]));
    const b = measureBreadth(END, coins(20), (a) => live.get(a) ?? [], () => []);
    expect(b.n).toBe(20);
    expect(b.above50).toBeCloseTo(0.2, 10);
    expect(b.open).toBe(false);
    expect(barCap('1h')).toBeGreaterThanOrEqual(HOURLY_DEPTH);
    expect(HOURLY_DEPTH).toBeGreaterThan(N);
  });

  test('an unknown result is measured again after 5 minutes, not cached for the hour', () => {
    const cs = coins(12);
    const deep = new Map(cs.map((a) => [a, series(90, HOURLY_DEPTH, END + 2 * H)]));
    let deepened = false;
    const live = (a: string) => (deepened ? deep.get(a)! : deep.get(a)!.slice(-300)); // 300 at boot, deepened later
    const t = END + 3 * H + 5_000;
    expect(marketBreadth(t, cs, live, () => [], noMemory).above50).toBeNull();
    deepened = true;
    expect(marketBreadth(t + 60_000, cs, live, () => [], noMemory).above50).toBeNull(); // still cached a minute later
    const b = marketBreadth(t + 5 * 60_000, cs, live, () => [], noMemory);
    expect(b.above50).toBe(0);
    expect(b.open).toBe(false);
  });

  test('is measured again as soon as the hourly bars are deepened', () => {
    const cs = coins(12);
    const deep = new Map(cs.map((a) => [a, series(90, HOURLY_DEPTH, END + 2 * H)]));
    let deepened = false;
    const live = (a: string) => (deepened ? deep.get(a)! : deep.get(a)!.slice(-300));
    const t = END + 3 * H + 7_000;
    forgetBreadth(); // the test above left this hour's result cached
    expect(marketBreadth(t, cs, live, () => [], noMemory).above50).toBeNull();
    deepened = true;
    expect(marketBreadth(t + 30_000, cs, live, () => [], noMemory).above50).toBeNull(); // without the reset: still cached
    forgetBreadth();
    expect(marketBreadth(t + 30_000, cs, live, () => [], noMemory).open).toBe(false);
  });
});

describe('after a restart, the last full reading stands in (Dec 21)', () => {
  const memory = (): BreadthMemory & { v: Breadth | null } => { const o = { v: null as Breadth | null, get: () => o.v, set: (b: Breadth) => { o.v = b; } }; return o; };
  const none = () => [] as Candle[];
  const falling = market(12, 0); // every coin below its average: buys paused

  test('a long signal in the minute after a restart is still held back', () => {
    const mem = memory();
    forgetBreadth();
    const before = marketBreadth(END + H + 5_000, falling.coins, falling.live, falling.load, mem);
    expect(before.open).toBe(false);
    expect(mem.v?.above50).toBe(0);
    forgetBreadth(); // restart: nothing cached, hourly bars not loaded yet
    const b = marketBreadth(END + 2 * H + 5_000, falling.coins, none, none, mem);
    expect(b.open).toBe(false);
    expect(b.above50).toBe(0);
    expect(b.asOf).toBe(END);
    expect(b.reason).toContain('last full reading');
    expect(b.reason).toContain('only 0 of 12 coins have 50 days of hourly bars');
    expect(b.reason).toMatch(/^0% of 12 coins above their 50-day average \(needs 30%\)/); // the BOT page's short form still reads it
    expect(gateEntry('long', b).ok).toBe(false);
    expect(gateEntry('short', b).ok).toBe(true);
  });
  test('the stand-in is measured again after 5 minutes, and a real reading replaces it', () => {
    const mem = memory();
    forgetBreadth();
    marketBreadth(END + H + 5_000, falling.coins, falling.live, falling.load, mem);
    forgetBreadth();
    let loaded = false;
    const rising = market(12, 12);
    const load = (a: string, tf: string, from: number) => (loaded ? rising.load(a, tf, from) : []);
    const t = END + H + 30_000; // same hour, bars not loaded yet
    expect(marketBreadth(t, rising.coins, none, load, mem).asOf).toBe(END);
    loaded = true;
    expect(marketBreadth(t + 60_000, rising.coins, none, load, mem).asOf).toBe(END); // cached a minute later
    const b = marketBreadth(t + 5 * 60_000, rising.coins, none, load, mem);
    expect(b.asOf).toBeUndefined();
    expect(b.open).toBe(true);
    expect(b.above50).toBe(1);
  });
  test('a short signal in the minute after a restart in a healthy market is held back too', () => {
    const mem = memory(), healthy = market(12, 9);
    forgetBreadth();
    marketBreadth(END + H + 5_000, healthy.coins, healthy.live, healthy.load, mem);
    forgetBreadth();
    const g = gateEntry('short', marketBreadth(END + 2 * H + 5_000, healthy.coins, none, none, mem));
    expect(g.ok).toBe(false);
    expect(g.reason).toMatch(/^market_breadth: 75% of 12 coins above their 50-day average \(shorts need under 30%\) at the last full reading/);
  });
  test(`after ${MARKET_GATE.lastKnownMs / H} hours without a reading the gate opens, as before`, () => {
    const mem = memory();
    forgetBreadth();
    marketBreadth(END + H + 5_000, falling.coins, falling.live, falling.load, mem);
    forgetBreadth();
    const t = END + H + MARKET_GATE.lastKnownMs + H + 5_000;
    const b = marketBreadth(t, falling.coins, none, none, mem);
    expect(b.above50).toBeNull();
    expect(b.open).toBe(true);
  });
  test('a stored reading is judged against the threshold in force now, not the one it was taken under', () => {
    const mem = memory();
    mem.v = { barT: END, above50: 0.25, n: 12, up: [], open: true, reason: 'taken when 20% was needed' };
    forgetBreadth();
    const b = marketBreadth(END + 2 * H + 5_000, falling.coins, none, none, mem);
    expect(b.asOf).toBe(END);
    expect(MARKET_GATE.minAbove50).toBeGreaterThan(0.25);
    expect(b.open).toBe(false);
  });
  test('the reading is kept in the settings table, so a restart does not lose it', () => {
    openDb(':memory:');
    resetBreadthMemory();
    forgetBreadth();
    marketBreadth(END + H + 5_000, falling.coins, falling.live, falling.load);
    expect(getSetting<Breadth | null>('market_breadth_last', null)?.above50).toBe(0);
    resetBreadthMemory(); // the new process has only the table
    forgetBreadth();
    expect(marketBreadth(END + 2 * H + 5_000, falling.coins, none, none).open).toBe(false);
    resetBreadthMemory();
    forgetBreadth();
  });
});

// After an outage the coins come back one by one, so the first signals saw a market of 10 or 20 coins (Dec 24).
describe('a partial reading does not speak for the whole market', () => {
  const memory = (v: Breadth | null = null): BreadthMemory & { v: Breadth | null } => { const o = { v, get: () => o.v, set: (b: Breadth) => { o.v = b; } }; return o; };
  const none = () => [] as Candle[];
  const weak = market(40, 4); // the four above their average are the first four fetched
  const only = (k: number) => (a: string, tf: string, from: number) => (Number(a.slice(1)) < k ? weak.load(a, tf, from) : []);
  const full: Breadth = { barT: END - 5 * H, above50: 0.075, n: 40, up: ['C0', 'C1', 'C39'], open: false, reason: '' };

  test('coins not in yet count as at the last full reading, until 90% of them are in', () => {
    expect(measureBreadth(END, weak.coins, none, only(10)).open).toBe(true); // 4 of the first 10: would have let buys through
    for (const k of [0, 9, 10, 13, 35]) {
      const mem = memory(full);
      forgetBreadth();
      const b = marketBreadth(END + H + 5_000, weak.coins, none, only(k), mem);
      // C0 to C3 are above now; C39 was at the last reading and isn't in yet
      expect(b.up.sort()).toEqual(k ? ['C0', 'C1', 'C2', 'C3', 'C39'] : ['C0', 'C1', 'C39']);
      expect(b).toMatchObject({ above50: (k ? 5 : 3) / 40, n: 40, open: false, asOf: END - 5 * H });
      expect(b.reason).toContain(`only ${k} of 40 coins`);
      expect(gateEntry('long', b).ok).toBe(false);
      expect(gateEntry('short', b).ok).toBe(true);
      expect(mem.v).toBe(full);
    }
    const mem = memory(full);
    forgetBreadth();
    const b = marketBreadth(END + H + 5_000, weak.coins, none, only(36), mem);
    expect(b.asOf).toBeUndefined();
    expect(b).toMatchObject({ n: 36, open: false });
    expect(mem.v?.barT).toBe(END);
  });
  test('a market that has turned since is seen as the coins come in', () => {
    const healthy = market(40, 40), load = (k: number) => (a: string, tf: string, from: number) => (Number(a.slice(1)) < k ? healthy.load(a, tf, from) : []);
    const read = (k: number) => { forgetBreadth(); return marketBreadth(END + H + 5_000, healthy.coins, none, load(k), memory(full)); };
    expect(read(5)).toMatchObject({ above50: 6 / 40, open: false }); // C0 to C4 now, C39 from before
    expect(read(11)).toMatchObject({ above50: 12 / 40, open: true });
  });
  test('a coin dropped from the list, or never measured, is left out of the share', () => {
    const last: Breadth = { ...full, up: ['C0', 'GONE'], all: [...coins(38), 'GONE'], n: 39 };
    forgetBreadth();
    const b = marketBreadth(END + H + 5_000, weak.coins, none, () => [], memory(last));
    expect(b).toMatchObject({ n: 38, up: ['C0'], above50: 1 / 38 }); // C38 and C39 are new and unknown
  });
  test('it is measured again after 5 minutes', () => {
    const mem = memory(full);
    let k = 12;
    const load = (a: string, tf: string, from: number) => only(k)(a, tf, from);
    forgetBreadth();
    const t = END + H + 5_000;
    expect(marketBreadth(t, weak.coins, none, load, mem).asOf).toBe(full.barT);
    k = 40;
    expect(marketBreadth(t + 60_000, weak.coins, none, load, mem).asOf).toBe(full.barT);
    expect(marketBreadth(t + 5 * 60_000, weak.coins, none, load, mem)).toMatchObject({ n: 40, above50: 0.1 });
  });
  test('with no full reading in the last day, a partial one is better than none, and is not remembered', () => {
    for (const v of [null, { ...full, barT: END - MARKET_GATE.lastKnownMs - H }]) {
      const mem = memory(v);
      forgetBreadth();
      const b = marketBreadth(END + H + 5_000, weak.coins, none, only(20), mem);
      expect(b).toMatchObject({ n: 20, above50: 0.2, open: false });
      expect(b.asOf).toBeUndefined();
      expect(mem.v).toBe(v);
    }
    forgetBreadth();
  });
});

describe('signals the gate holds back', () => {
  beforeAll(() => { openDb(':memory:'); });

  test('are tagged market_breadth on the shadow record', () => {
    getDb().query('INSERT INTO candidates (id, ts, instrument, strategy, direction, score, status, reasons, evidence, costs, expires_at, order_id, regime) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run('cg', Date.now(), 'coinbase:BTC-USD', 'x@1', 'long', 70, 'rejected', j({ reject: 'market_breadth: 5% of 40 coins above their 50-day average (needs 30%)' }), j({}), null, Date.now(), null, null);
    expect(classifyCandidate('cg')).toEqual({ outcome: 'blocked', blockedBy: 'market_breadth' });
  });

  test("don't count toward retiring the strategy; everything else still does", () => {
    const ins = (id: string, ret: number, blockedBy: string | null) =>
      getDb().query("INSERT INTO shadow_trades (id, ts, strategy_id, stage, status, ret, ret_fut, outcome, blocked_by) VALUES (?,?,?,'paper','closed',?,?,?,?)")
        .run(id, Date.now() - H, 'gated', ret, ret, blockedBy ? 'blocked' : 'traded', blockedBy);
    for (let k = 0; k < 40; k++) ins(`g${k}`, -0.006, 'market_breadth'); // a long falling market, all held back
    const held = demotionStatus([{ id: 'gated', stage: 'paper', approved_at: Date.now() - DAY }])[0];
    expect(held.shadow.closed).toBe(0);
    expect(held.demote).toBe(false);
    for (let k = 0; k < DEMOTION_RULES.minTrades; k++) ins(`s${k}`, -0.006, 'score'); // losers held back by scoring still count
    expect(demotionStatus([{ id: 'gated', stage: 'paper', approved_at: Date.now() - DAY }])[0].demote).toBe(true);
  });
});

describe("the gate's record (BOT page scorecard)", () => {
  beforeAll(() => { openDb(':memory:'); });
  const T0 = Date.now() - 3 * DAY;
  let k = 0;
  /** a shadow on `coin`; filled ones enter at `at` (hours after T0) and, when closed, exit `hold` hours later */
  const ins = (id: string, o: { ts?: number; coin?: string; status: string; outcome: string; blockedBy?: string | null; r?: number | null; at?: number | null; hold?: number }) => {
    const filled = o.status === 'open' || o.status === 'closed';
    const at = o.at === undefined ? ++k : o.at;
    const entryT = filled && at != null ? T0 + at * H : null;
    const exitT = o.status === 'closed' && entryT != null ? entryT + (o.hold ?? 0.5) * H : null;
    getDb().query(`INSERT INTO shadow_trades (id, ts, strategy_id, stage, instrument, asset, tf, direction, ref, stop, target, status, entry, entry_t, exit_t, r_mult, r_mult_fut, outcome, blocked_by)
      VALUES (?,?,'breakout_week@1','paper',?,?,'1h','long',100,90,160,?,?,?,?,?,?,?,?)`)
      // r_mult (spot) is set off by 9 so the test shows which costing was read
      .run(id, o.ts ?? T0 + H, `coinbase:${o.coin ?? id}-USD`, o.coin ?? id, o.status, filled ? 100 : null, entryT, exitT,
        o.r == null ? null : o.r + 9, o.r ?? null, o.outcome, o.blockedBy ?? null);
  };
  const off = VENUE === 'futures' ? 0 : 9;

  test('is empty until the gate has held something back', () => {
    expect(gateRecord(() => 100)).toBeNull();
  });

  test('held-back setups against the ones let through over the same days, at the venue AXON trades', () => {
    ins('h1', { ts: T0, status: 'closed', outcome: 'blocked', blockedBy: 'market_breadth', r: -1 });
    ins('h2', { status: 'closed', outcome: 'blocked', blockedBy: 'market_breadth', r: -1 });
    ins('h3', { status: 'closed', outcome: 'blocked', blockedBy: 'market_breadth', r: 2.5 });
    ins('h4', { status: 'open', outcome: 'blocked', blockedBy: 'market_breadth' }); // entry 100, stop 90: 105 is +0.5R
    ins('h5', { status: 'missed', outcome: 'blocked', blockedBy: 'market_breadth' });
    ins('h6', { status: 'void', outcome: 'blocked', blockedBy: 'market_breadth', r: -1 }); // void: never counted
    ins('t1', { status: 'closed', outcome: 'traded', r: 1 });
    ins('t2', { status: 'closed', outcome: 'traded', r: -0.5 });
    ins('t0', { ts: T0 - DAY, status: 'closed', outcome: 'traded', r: 5 }); // before the gate's first hold: not the same days
    ins('x1', { status: 'closed', outcome: 'blocked', blockedBy: 'score', r: -3 }); // other blockers are not the gate's
    ins('x2', { status: 'closed', outcome: 'shadow_only', blockedBy: 'stage:research', r: -3 });
    const g = gateRecord(() => 105)!;
    expect(g.since).toBe(T0);
    expect(g.held).toMatchObject({ signals: 5, closed: 3, wins: 1, open: 1, openMarked: 1, missed: 1, overlap: 0 });
    expect(g.held.sumR).toBeCloseTo(0.5 + 3 * off, 10);
    expect(g.held.avgR!).toBeCloseTo((0.5 + 3 * off) / 3, 10);
    expect(g.held.openR!).toBeCloseTo(0.5, 10);
    expect(g.taken).toMatchObject({ signals: 2, closed: 2, open: 0, openR: null });
    expect(g.taken.sumR).toBeCloseTo(0.5 + 2 * off, 10);
  });

  test('an open shadow with no price yet is counted but its mark is unknown, not zero', () => {
    expect(gateRecord(() => null)!.held).toMatchObject({ open: 1, openR: null, openMarked: 0 });
  });

  test('one position per coin: a held-back setup on a coin the bot was already in is left out', () => {
    // two strategies fire on SOL while the gate is shut: the second fills while the first is still held
    ins('s1', { coin: 'SOL', status: 'closed', outcome: 'blocked', blockedBy: 'market_breadth', r: -1, at: 10, hold: 5 });
    ins('s2', { coin: 'SOL', status: 'closed', outcome: 'blocked', blockedBy: 'market_breadth', r: -1, at: 12, hold: 5 });
    ins('s3', { coin: 'SOL', status: 'closed', outcome: 'blocked', blockedBy: 'market_breadth', r: 2, at: 15, hold: 1 }); // s1 exited at 15: free again
    // a real position on ADA from hour 20 to 30 blocks a held-back ADA fill at hour 25
    getDb().query("INSERT INTO positions (id, instrument, asset, side, qty, entry_price, opened_at, closed_at, status) VALUES ('p1','coinbase:ADA-USD','ADA','long',1,1,?,?,'closed')")
      .run(T0 + 20 * H, T0 + 30 * H);
    ins('a1', { coin: 'ADA', status: 'closed', outcome: 'blocked', blockedBy: 'market_breadth', r: -1, at: 25 });
    const g = gateRecord(() => 105)!;
    expect(g.held.overlap).toBe(2); // s2 and a1
    expect(g.held.closed).toBe(3 + 2); // h1-h3, s1, s3
    expect(g.held.sumR).toBeCloseTo(0.5 + 1 + 5 * off, 10);
  });
});
