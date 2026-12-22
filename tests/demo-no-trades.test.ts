// The public demo (AXON_DEMO=1) places no trades, not even on paper: the same signal that becomes an order on a normal
// AXON stops short of one there, and is still shown on the BOT page.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { openDb, getDb } from '../server/core/db';
import { paper } from '../server/trading/paper';
import { hub } from '../server/market/hub';
import { health } from '../server/market/health';
import { shared } from '../server/agents/state';
import { A07, route } from '../server/agents/trading-agents';
import { seedStrategies, listStrategies } from '../server/trading/research';
import { setupsSince } from '../server/trading/setups';
import { classifyCandidate, gateRecord } from '../server/trading/shadow';

const H = 3_600_000;
const T0 = Date.now() - 1000;
const count = (table: string) => (getDb().query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
let beat: ReturnType<typeof setInterval>;

function book(asset: string) {
  const id = `coinbase:${asset}-USD`;
  hub.onBook({ instrumentId: id, valid: true, ts: Date.now(),
    bids: Array.from({ length: 20 }, (_, i) => ({ p: +(99.99 - i * 0.01).toFixed(2), s: 1000 })),
    asks: Array.from({ length: 20 }, (_, i) => ({ p: +(100.01 + i * 0.01).toFixed(2), s: 1000 })) });
  shared.features.set(asset, { quality: 'ok', issues: [], imbalance50: null, spreadBps: 2, volZ5m: 0, venueDevBps: {} } as any);
  shared.regimes.set(asset, { trend: 'trending_up' } as any);
  return id;
}
/** Send a fresh buy signal down the live path, exactly as a bar close does. */
function signal(asset: string) {
  book(asset);
  const s = { ...listStrategies().find((x) => x.id === 'breakout_week')!, regimes: ['trending_up'] };
  return route(asset, '1h', s, { direction: 'long', ref: 100, stop: 95, target: 130, maxBars: 48, barTime: Date.now() - H, evidence: {}, rationale: 'test' } as any);
}
async function onDemo<R>(f: () => Promise<R>): Promise<R> {
  process.env.AXON_DEMO = '1';
  try { return await f(); } finally { delete process.env.AXON_DEMO; }
}

beforeAll(() => {
  openDb(':memory:');
  seedStrategies();
  paper.init();
  A07.start();
  const h = health('coinbase'); h.up(); h.message();
  beat = setInterval(() => h.message(), 200);
});
afterAll(() => { clearInterval(beat); A07.stop?.(); });

describe('the public demo places no trades', () => {
  test('a good signal stops before the order, and the BOT page shows it as a signal', async () => {
    const r = await onDemo(() => signal('ETH'));
    expect(r.summary).toContain('places no trades');
    expect([count('orders'), count('positions'), count('risk_decisions'), paper.working.size, paper.positions.size]).toEqual([0, 0, 0, 0, 0]);
    const s = setupsSince(T0, () => 100);
    expect(s.map((x) => [x.asset, x.result])).toEqual([['ETH', 'signal']]);
    expect(s[0].reason).toBe('passed scoring; this demo places no trades');
    expect(classifyCandidate(r.candId)).toEqual({ outcome: 'blocked', blockedBy: 'signals_only' });
  });

  test('nothing else can open one there either', async () => {
    const id = book('ETH');
    const req = { intent: { clientOrderId: 'ax-demo-1', instrumentId: id, asset: 'ETH', side: 'buy', purpose: 'entry', refPrice: 99.99, orderType: 'limit', limitPrice: 99.99, stop: 95, target: 130,
      strategyId: 'breakout_week@1.0.0', createdAt: Date.now(), mode: 'paper' }, agent: 'test', confidence: 0.6, rationale: '', evidence: [], invalidation: '', timeStopAt: Date.now() + H, strategyApproved: true, correlations: {} } as any;
    await onDemo(async () => { await expect(paper.submitEntry(req)).rejects.toThrow('places no trades'); });
    expect([count('orders'), count('risk_decisions'), paper.working.size]).toEqual([0, 0, 0]);
  });

  test('the same signal on a normal AXON still becomes an order', async () => {
    const r = await signal('SOL');
    expect(classifyCandidate(r.candId)).toEqual({ outcome: 'traded', blockedBy: null });
    expect(count('orders')).toBe(1);
    expect(paper.working.size + paper.positions.size).toBe(1);
  });

  test("the pause's record counts demo signals as let through", () => {
    const add = (id: string, outcome: string, blocked: string | null, r: number) =>
      getDb().query(`INSERT INTO shadow_trades (id, ts, strategy_id, stage, instrument, asset, tf, direction, signal_t, ref, stop, target, status, outcome, blocked_by, entry, r_mult, r_mult_fut)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(id, T0, 'breakout_week', 'paper', `coinbase:${id}-USD`, id, '1h', 'long', T0, 100, 90, 160, 'closed', outcome, blocked, 100, r, r);
    add('A', 'blocked', 'market_breadth', -1); add('B', 'blocked', 'signals_only', 2); add('C', 'traded', null, 1); add('D', 'blocked', 'score', 5);
    const g = gateRecord(() => null)!;
    expect([g.held.sumR, g.taken.sumR, g.taken.closed]).toEqual([-1, 3, 2]);
  });
});
