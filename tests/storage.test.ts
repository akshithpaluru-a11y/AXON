// Storage upkeep: retention only removes log/cache rows older than any reader uses, the indexed queries return exactly
// what the old full scans returned, and a failed job record never escapes the agent scheduler.
import { beforeAll, describe, expect, test } from 'bun:test';
import { openDb, getDb, j, pruneHistory, RETENTION, OPEN_BROKER_ROWS } from '../server/core/db';
import { TERMINAL } from '../server/broker/mirror';
import { pooledResearch } from '../server/trading/shadow';
import { AgentRuntime } from '../server/agents/runtime';

const DAY = 86_400_000;
beforeAll(() => { openDb(':memory:'); });

describe('pruneHistory', () => {
  test('drops job records and cached candles just outside the window, keeps those just inside', () => {
    const d = getDb();
    const t = 1_800_000_000_000;
    const keepJob = t - RETENTION.agentJobsDays * DAY + 1000, dropJob = t - RETENTION.agentJobsDays * DAY - 1000;
    for (const [id, agent, ts] of [['j1', 'A03', keepJob], ['j2', 'A03', dropJob], ['j3', 'A10', dropJob], ['j4', 'A10', t]] as const) {
      d.query('INSERT INTO agent_jobs (id, agent, started_at, status) VALUES (?,?,?,?)').run(id, agent, ts, 'ok');
    }
    const ins = d.query('INSERT INTO candles_cache (instrument, tf, t, o, h, l, c, v) VALUES (?,?,?,1,1,1,1,1)');
    for (const tf of ['5m', '1h']) {
      const days = RETENTION.candleDays[tf];
      ins.run('coinbase:BTC-USD', tf, t - days * DAY + 1000);
      ins.run('coinbase:BTC-USD', tf, t - days * DAY - 1000);
    }
    ins.run('coinbase:BTC-USD', '1d', t - 900 * DAY); // a timeframe with no retention rule is left alone
    expect(pruneHistory(t)).toEqual({ jobs: 2, candles: 2, backtests: 0, funding: 0 });
    expect((d.query('SELECT id FROM agent_jobs ORDER BY id').all() as { id: string }[]).map((r) => r.id)).toEqual(['j1', 'j4']);
    expect((d.query('SELECT COUNT(*) AS n FROM candles_cache').get() as { n: number }).n).toBe(3);
    expect(pruneHistory(t)).toEqual({ jobs: 0, candles: 0, backtests: 0, funding: 0 });
  });
  test('hourly funding rates older than the window go, newer ones stay', () => {
    const d = getDb();
    const t = 1_800_000_000_000, edge = t - RETENTION.fundingDays * DAY;
    const ins = d.query('INSERT INTO funding_rates (symbol, t, rate) VALUES (?,?,?)');
    ins.run('PF_XBTUSD', edge - 3_600_000, 1e-5); ins.run('PF_XBTUSD', edge + 3_600_000, 2e-5); ins.run('PF_ETHUSD', t, 3e-5);
    expect(pruneHistory(t).funding).toBe(1);
    expect((d.query('SELECT COUNT(*) AS n FROM funding_rates').get() as { n: number }).n).toBe(2);
    d.exec('DELETE FROM funding_rates');
  });
  test('old walk-forwards go, except the latest per strategy and coin and any a proposal cites', () => {
    const d = getDb();
    const t = 1_900_000_000_000, old = t - RETENTION.walkForwardDays * DAY - 1000, recent = t - RETENTION.walkForwardDays * DAY + 1000;
    const bt = d.query('INSERT INTO backtests (id, ts, strategy_id, instrument, kind, result) VALUES (?,?,?,?,?,?)');
    bt.run('w1', old - 2000, 'alpha', 'coinbase:BTC-USD', 'walkforward', '{}');  // superseded and old: goes
    bt.run('w2', old - 1000, 'alpha', 'coinbase:BTC-USD', 'walkforward', '{}');  // superseded, old, but cited by a proposal: stays
    bt.run('w3', recent, 'alpha', 'coinbase:BTC-USD', 'walkforward', '{}');      // latest for alpha/BTC: stays
    bt.run('w4', old - 5000, 'alpha', 'coinbase:ETH-USD', 'walkforward', '{}');  // old but still the latest for alpha/ETH: stays
    bt.run('w5', old - 5000, 'beta', 'coinbase:BTC-USD', 'walkforward', '{}');   // superseded by w6 and old: goes
    bt.run('w6', old, 'beta', 'coinbase:BTC-USD', 'walkforward', '{}');          // latest for beta/BTC, however old: stays
    bt.run('b1', old - 9000, 'alpha', 'coinbase:BTC-USD', 'backtest', '{}');     // single backtests are not touched
    d.query("INSERT INTO proposals (id, ts, agent, strategy_id, kind, params, evidence, status) VALUES ('p1', ?, 'A08', 'alpha', 'params_update', '{}', ?, 'approved')").run(old, j({ backtestId: 'w2' }));
    d.query("INSERT INTO proposals (id, ts, agent, strategy_id, kind, params, evidence, status) VALUES ('p2', ?, 'A08', 'alpha', 'params_update', '{}', 'not json', 'rejected')").run(old);
    expect(pruneHistory(t).backtests).toBe(2);
    expect((d.query('SELECT id FROM backtests ORDER BY id').all() as { id: string }[]).map((r) => r.id)).toEqual(['b1', 'w2', 'w3', 'w4', 'w6']);
  });
  test('research never asks for more history than the cache keeps', () => {
    expect(RETENTION.candleDays['5m']).toBeGreaterThan(30); // manual research allows up to 30 days on any timeframe
    expect(RETENTION.candleDays['15m']).toBeGreaterThan(30);
    expect(RETENTION.candleDays['1h']).toBeGreaterThan(120); // A08 reads 120 days of 1h bars
  });
});

describe('broker_orders open-row filter', () => {
  test('the SQL status list is exactly the mirror TERMINAL set', () => {
    const sqlList = [...OPEN_BROKER_ROWS.matchAll(/'([a-z_]+)'/g)].map((m) => m[1]).sort();
    expect(sqlList).toEqual([...TERMINAL].sort());
  });
  test('SQL pre-filter keeps exactly the rows the JS filter keeps, NULL status included, and uses the partial index', () => {
    const d = getDb();
    const statuses = [null, 'new', 'accepted', 'pending_new', 'partially_filled', 'pending_cancel', ...TERMINAL];
    statuses.forEach((s, i) => d.query('INSERT INTO broker_orders (id, ts, broker, symbol, status) VALUES (?,?,?,?,?)').run(`b${i}`, i, 'alpaca', 'BTC/USD', s));
    const all = d.query('SELECT * FROM broker_orders WHERE broker=? ORDER BY ts').all('alpaca') as { id: string; status: string | null }[];
    const sql = d.query(`SELECT * FROM broker_orders WHERE broker=? AND ${OPEN_BROKER_ROWS} ORDER BY ts`).all('alpaca') as { id: string }[];
    expect(sql.map((r) => r.id)).toEqual(all.filter((r) => !TERMINAL.has(r.status as string)).map((r) => r.id));
    for (const [q, args] of [[`WHERE broker=? AND ${OPEN_BROKER_ROWS} ORDER BY ts`, ['alpaca']], [`WHERE broker=? AND ${OPEN_BROKER_ROWS} AND symbol=? ORDER BY ts`, ['alpaca', 'BTC/USD']]] as const) {
      const plan = (d.query(`EXPLAIN QUERY PLAN SELECT * FROM broker_orders ${q}`).all(...args) as { detail: string }[]).map((r) => r.detail).join(' | ');
      expect(plan).toContain('broker_orders_open');
    }
  });
});

describe('pooledResearch', () => {
  // The previous implementation: read every walk-forward of the last 14 days newest first, keep the first per coin.
  const reference = (strategyId: string) => {
    const rows = getDb().query(`SELECT instrument, result FROM backtests WHERE strategy_id=? AND kind='walkforward' AND ts > ? ORDER BY ts DESC`)
      .all(strategyId, Date.now() - 14 * DAY) as { instrument: string; result: string }[];
    const seen = new Set<string>();
    let trades = 0, gp = 0, gl = 0;
    for (const r of rows) {
      if (seen.has(r.instrument)) continue;
      seen.add(r.instrument);
      try { const o = JSON.parse(r.result)?.oos; if (!o) continue; trades += Number(o.trades) || 0; gp += Number(o.grossProfit) || 0; gl += Number(o.grossLoss) || 0; } catch { /* skip */ }
    }
    return { assets: seen.size, trades, profitFactor: gl > 0 ? gp / gl : null, expectancy: trades ? (gp - gl) / trades : null };
  };
  test('uses only the newest result per coin and matches the full-scan version exactly', () => {
    const d = getDb();
    const ins = d.query(`INSERT INTO backtests (id, ts, strategy_id, instrument, kind, result) VALUES (?,?,?,?,?,?)`);
    const t = Date.now();
    let n = 0;
    const add = (inst: string, ago: number, oos: unknown, kind = 'walkforward', raw?: string) => ins.run(`bt${n++}`, t - ago, 'tp', inst, kind, raw ?? j({ oos }));
    add('coinbase:BTC-USD', 1 * DAY, { trades: 10, grossProfit: 0.3, grossLoss: 0.1 });
    add('coinbase:BTC-USD', 2 * DAY, { trades: 99, grossProfit: 9, grossLoss: 1 }); // older duplicate: ignored
    add('coinbase:ETH-USD', 3 * DAY, { trades: 7, grossProfit: 0.07, grossLoss: 0.21 });
    add('coinbase:SOL-USD', 0.5 * DAY, null, 'walkforward', '{not json'); // unreadable newest row: counts the coin, adds nothing
    add('coinbase:SOL-USD', 1.5 * DAY, { trades: 50, grossProfit: 5, grossLoss: 1 });
    add('coinbase:AVAX-USD', 20 * DAY, { trades: 5, grossProfit: 1, grossLoss: 0 }); // outside 14 days
    add('coinbase:LINK-USD', 1 * DAY, { trades: 5, grossProfit: 1, grossLoss: 0 }, 'backtest'); // not a walk-forward
    const got = pooledResearch('tp');
    expect(got).toEqual(reference('tp'));
    expect(got.assets).toBe(3);
    expect(got.trades).toBe(17);
    const plan = (d.query(`EXPLAIN QUERY PLAN SELECT instrument, MAX(ts) FROM backtests WHERE strategy_id='tp' AND kind='walkforward' AND ts > 0 GROUP BY instrument`).all() as { detail: string }[]).map((r) => r.detail).join(' | ');
    expect(plan).toContain('backtests_latest');
  });
});

describe('agent job records', () => {
  test('a failed job-record write is logged, and the job still runs and resolves', async () => {
    const a = new AgentRuntime({ id: 'T99-test', name: 'test', role: 'test', canTrade: false, timeoutMs: 1000, intervalMs: 60_000 } as any);
    const d = getDb();
    d.exec(`CREATE TRIGGER block_jobs BEFORE INSERT ON agent_jobs WHEN NEW.agent = 'T99-test' BEGIN SELECT RAISE(ABORT, 'disk full (simulated)'); END`);
    try {
      const res = await a.job('probe', async () => ({ summary: 'ran' }));
      expect(res?.summary).toBe('ran');
    } finally { d.exec('DROP TRIGGER block_jobs'); }
  });
});

describe('Kraken book coins (AXON_KRAKEN_BOOKS)', () => {
  test('default BTC only; "all", "0" and lists parse as documented', async () => {
    const { parseBookAssets } = await import('../server/adapters/kraken');
    const { ASSETS, onVenue } = await import('../server/core/registry');
    const onKraken = ASSETS.filter((a) => onVenue(a, 'kraken')).length;
    expect(parseBookAssets(undefined)).toEqual(['BTC']);
    expect(parseBookAssets('0')).toEqual([]);
    expect(parseBookAssets('off')).toEqual([]);
    expect(parseBookAssets('all').length).toBe(onKraken);
    expect(parseBookAssets('1').length).toBe(onKraken);
    expect(parseBookAssets(' btc, eth ,NOPE')).toEqual(['BTC', 'ETH']);
  });
});

describe('coin registry', () => {
  test('a coin a venue does not list gets no instrument there, and every coin trades on Coinbase', async () => {
    const { ASSETS, INSTRUMENTS, spotFor, perpFor, onVenue } = await import('../server/core/registry');
    for (const a of ASSETS) {
      expect(spotFor(a.id, 'coinbase')).toBeDefined();
      expect(!!spotFor(a.id, 'binanceus')).toBe(onVenue(a, 'binanceus'));
      expect(!!spotFor(a.id, 'kraken')).toBe(onVenue(a, 'kraken'));
      expect(!!perpFor(a.id)).toBe(onVenue(a, 'krakenfut'));
    }
    expect(spotFor('TAO', 'binanceus')).toBeUndefined(); // Binance.US does not list TAO
    expect(new Set(INSTRUMENTS.map((i) => i.id)).size).toBe(INSTRUMENTS.length);
    expect(new Set(ASSETS.map((a) => a.id)).size).toBe(ASSETS.length);
  });
});
