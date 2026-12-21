// SQLite persistence (bun:sqlite, WAL). Versioned forward migrations; every migration is additive so
// rollback = restore the pre-upgrade backup taken automatically before migrating (see docs/RUNBOOK.md).
import { Database } from 'bun:sqlite';
import { mkdirSync, existsSync, copyFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { log } from './util';

const MIGRATIONS: string[] = [
  // 1: core schema
  `
  CREATE TABLE audit_log (id INTEGER PRIMARY KEY AUTOINCREMENT, ts INTEGER NOT NULL, actor TEXT NOT NULL, action TEXT NOT NULL, detail TEXT);
  CREATE INDEX audit_ts ON audit_log(ts);

  CREATE TABLE candles_cache (instrument TEXT NOT NULL, tf TEXT NOT NULL, t INTEGER NOT NULL, o REAL, h REAL, l REAL, c REAL, v REAL, q REAL, bv REAL, sv REAL, src TEXT, fetched_at INTEGER,
    PRIMARY KEY (instrument, tf, t)) WITHOUT ROWID;

  CREATE TABLE news (id TEXT PRIMARY KEY, url TEXT, source TEXT, title TEXT, summary TEXT, published_at INTEGER, ingested_at INTEGER,
    assets TEXT, event_type TEXT, verification TEXT, credibility REAL, sentiment REAL, impact TEXT, cluster_id TEXT, revision INTEGER DEFAULT 1, content_hash TEXT);
  CREATE INDEX news_pub ON news(published_at);

  CREATE TABLE observations (id TEXT PRIMARY KEY, ts INTEGER NOT NULL, kind TEXT NOT NULL, source TEXT, asset TEXT, agent TEXT, confidence REAL,
    content TEXT, evidence TEXT, conditions TEXT, outcome TEXT, verified INTEGER DEFAULT 0, ref TEXT, features TEXT);
  CREATE INDEX obs_ts ON observations(ts);
  CREATE INDEX obs_asset ON observations(asset, ts);
  CREATE VIRTUAL TABLE observations_fts USING fts5(id UNINDEXED, content, asset, agent);

  CREATE TABLE signals (id TEXT PRIMARY KEY, ts INTEGER, agent TEXT, strategy TEXT, instrument TEXT, direction TEXT, score REAL, horizon TEXT,
    evidence TEXT, invalidation TEXT, expires_at INTEGER, status TEXT, rejection TEXT, detail TEXT);
  CREATE INDEX signals_ts ON signals(ts);

  CREATE TABLE agent_jobs (id TEXT PRIMARY KEY, agent TEXT, started_at INTEGER, ended_at INTEGER, status TEXT, task TEXT, summary TEXT, duration_ms REAL, error TEXT, outputs TEXT);
  CREATE INDEX jobs_agent ON agent_jobs(agent, started_at);

  CREATE TABLE risk_policy (version INTEGER PRIMARY KEY, ts INTEGER, policy TEXT, changed_by TEXT, note TEXT);
  CREATE TABLE risk_decisions (id TEXT PRIMARY KEY, ts INTEGER, client_order_id TEXT, approved INTEGER, checks TEXT, policy_version INTEGER, mode TEXT);
  CREATE INDEX riskd_ts ON risk_decisions(ts);

  CREATE TABLE orders (id TEXT PRIMARY KEY, client_order_id TEXT UNIQUE NOT NULL, ts INTEGER, instrument TEXT, side TEXT, type TEXT, qty REAL, limit_price REAL,
    status TEXT, mode TEXT, intent TEXT, strategy TEXT, agent TEXT, confidence REAL, rationale TEXT, evidence TEXT, invalidation TEXT,
    stop REAL, take_profit REAL, time_stop_at INTEGER, filled_qty REAL DEFAULT 0, avg_price REAL, fees REAL DEFAULT 0, slippage_bps REAL,
    latency_ms REAL, reject_reason TEXT, updated_at INTEGER, position_id TEXT, ref_price REAL);
  CREATE INDEX orders_ts ON orders(ts);
  CREATE TABLE order_events (id INTEGER PRIMARY KEY AUTOINCREMENT, order_id TEXT, ts INTEGER, from_status TEXT, to_status TEXT, detail TEXT);
  CREATE TABLE fills (id TEXT PRIMARY KEY, order_id TEXT, ts INTEGER, price REAL, qty REAL, fee REAL, liquidity TEXT, book_ts INTEGER);

  CREATE TABLE positions (id TEXT PRIMARY KEY, instrument TEXT, asset TEXT, side TEXT, qty REAL, entry_price REAL, opened_at INTEGER, closed_at INTEGER,
    exit_price REAL, stop REAL, take_profit REAL, time_stop_at INTEGER, strategy TEXT, agent TEXT, realized_pnl REAL DEFAULT 0, fees REAL DEFAULT 0,
    status TEXT, mode TEXT, entry_order_id TEXT, exit_order_id TEXT, exit_reason TEXT, mfe REAL DEFAULT 0, mae REAL DEFAULT 0, meta TEXT);
  CREATE INDEX pos_status ON positions(status);

  CREATE TABLE equity_snapshots (ts INTEGER, mode TEXT, equity REAL, cash REAL, unrealized REAL, realized REAL, exposure REAL, PRIMARY KEY (ts, mode));

  CREATE TABLE alerts (id TEXT PRIMARY KEY, instrument TEXT, cond TEXT, price REAL, created_at INTEGER, triggered_at INTEGER, status TEXT, note TEXT, trigger_price REAL);
  CREATE TABLE drawings (key TEXT PRIMARY KEY, json TEXT, updated_at INTEGER);
  CREATE TABLE workspaces (id TEXT PRIMARY KEY, name TEXT, json TEXT, updated_at INTEGER);

  CREATE TABLE strategies (id TEXT PRIMARY KEY, version TEXT, name TEXT, description TEXT, params TEXT, stage TEXT, approved_modes TEXT,
    approved_by TEXT, approved_at INTEGER, regimes TEXT, tf TEXT, updated_at INTEGER);
  CREATE TABLE proposals (id TEXT PRIMARY KEY, ts INTEGER, agent TEXT, strategy_id TEXT, kind TEXT, params TEXT, evidence TEXT, status TEXT,
    decided_at INTEGER, decided_by TEXT, note TEXT);
  CREATE TABLE backtests (id TEXT PRIMARY KEY, ts INTEGER, strategy_id TEXT, params TEXT, instrument TEXT, tf TEXT, from_ts INTEGER, to_ts INTEGER, kind TEXT, result TEXT, config_hash TEXT);

  CREATE TABLE candidates (id TEXT PRIMARY KEY, ts INTEGER, instrument TEXT, strategy TEXT, direction TEXT, score REAL, status TEXT, reasons TEXT,
    evidence TEXT, costs TEXT, expires_at INTEGER, order_id TEXT, regime TEXT);
  CREATE INDEX cand_ts ON candidates(ts);

  CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT);
  `,
  // 2: broker mirror (Alpaca paper). A "cycle" is one AXON entry decision and everything the mirror did for it.
  `
  CREATE TABLE broker_orders (id TEXT PRIMARY KEY, ts INTEGER, broker TEXT, cycle_id TEXT, role TEXT, axon_order_id TEXT, position_id TEXT,
    client_order_id TEXT, broker_order_id TEXT, symbol TEXT, side TEXT, type TEXT, qty REAL, limit_price REAL, status TEXT,
    filled_qty REAL, filled_avg_price REAL, error TEXT, expires_at INTEGER, updated_at INTEGER);
  CREATE INDEX broker_orders_ts ON broker_orders(ts);
  CREATE INDEX broker_orders_cycle ON broker_orders(cycle_id);
  CREATE INDEX broker_orders_status ON broker_orders(status);
  CREATE TABLE broker_symbols (broker TEXT NOT NULL, symbol TEXT NOT NULL, instrument TEXT, state TEXT, cycle_id TEXT, since INTEGER, note TEXT,
    updated_at INTEGER, PRIMARY KEY (broker, symbol));
  `,
  // 3: shadow trades. Every strategy signal, taken or not, followed forward on closed bars as if it had been traded.
  `
  CREATE TABLE shadow_trades (id TEXT PRIMARY KEY, ts INTEGER, strategy TEXT, strategy_id TEXT, stage TEXT, instrument TEXT, asset TEXT, tf TEXT,
    direction TEXT, signal_t INTEGER, ref REAL, stop REAL, target REAL, max_bars INTEGER, candidate_id TEXT, outcome TEXT, blocked_by TEXT,
    status TEXT, waited INTEGER, held INTEGER, last_bar_t INTEGER, entry_t INTEGER, entry REAL, entry_fee REAL, exit_t INTEGER, exit REAL,
    exit_reason TEXT, ret REAL, r_mult REAL, updated_at INTEGER);
  CREATE INDEX shadow_active ON shadow_trades(status, asset, tf);
  CREATE INDEX shadow_ts ON shadow_trades(ts);
  CREATE INDEX shadow_strategy ON shadow_trades(strategy_id, status);
  `,
  // 4: indexes for polled queries that otherwise read the whole table, so their cost grew with history:
  //  - the dashboard's newest-first job history (the per-agent query already uses jobs_agent)
  //  - the Alpaca mirror's 2 s poll reads only its open rows (the WHERE text must match OPEN_BROKER_ROWS exactly)
  //  - the latest walk-forward per (strategy, coin) for pooled research (A08 every 5 min, BOT page every 30 s)
  `
  CREATE INDEX jobs_started ON agent_jobs(started_at);
  CREATE INDEX broker_orders_open ON broker_orders(broker, ts) WHERE (status IS NULL OR status NOT IN ('filled','canceled','expired','rejected','replaced','done_for_day','skipped','error'));
  CREATE INDEX backtests_latest ON backtests(strategy_id, kind, instrument, ts);
  `,
  // 5: each shadow trade also costed as a perpetual future (futures fees, funding instead of borrow), for comparison only
  `
  ALTER TABLE shadow_trades ADD COLUMN ret_fut REAL;
  ALTER TABLE shadow_trades ADD COLUMN r_mult_fut REAL;
  ALTER TABLE shadow_trades ADD COLUMN funding REAL;
  `,
  // 6: the stop a shadow trade kept open past its hold time has ratcheted to (shared/timeexit.ts); stop stays the initial risk
  `
  ALTER TABLE shadow_trades ADD COLUMN lock_stop REAL;
  `,
  // 7: Kraken Futures' hourly funding rates (relative, per hour; t = hour start), so funding for past hours survives a
  // restart instead of being guessed from the current rate (krakenfut.ts loads them, shadow.ts fundingSum reads them)
  `
  CREATE TABLE funding_rates (symbol TEXT NOT NULL, t INTEGER NOT NULL, rate REAL NOT NULL, PRIMARY KEY (symbol, t)) WITHOUT ROWID;
  `,
];

/** Non-terminal broker_orders rows. Identical text to the broker_orders_open index's WHERE, so SQLite uses that index. */
export const OPEN_BROKER_ROWS = `(status IS NULL OR status NOT IN ('filled','canceled','expired','rejected','replaced','done_for_day','skipped','error'))`;

/** Retention for pure logs and caches. Nothing trading, risk, research or the dashboard reads is older than this: the UI
 *  shows the latest 1000 jobs at most (about 4 hours); research reads at most 30 days of 5m/15m and 120 days of 1h.
 *  Walk-forward results (~5 KB each, about 400 an hour) are kept for walkForwardDays; older ones go unless they are
 *  the latest for their strategy and coin (what promotion and the evidence cap read) or a proposal cites them. */
export const RETENTION = { agentJobsDays: 7, walkForwardDays: 1, fundingDays: 180, candleDays: { '5m': 35, '15m': 35, '1h': 125 } as Record<string, number> };

/** Delete expired job records, superseded walk-forward results and cached research candles. Freed pages are reused, so
 *  the file stops growing. */
export function pruneHistory(t = Date.now()) {
  const d = getDb();
  const DAY = 86_400_000;
  let jobs = 0; // per agent, so each delete is a range scan on jobs_agent (agent, started_at)
  for (const { agent } of d.query('SELECT DISTINCT agent FROM agent_jobs').all() as { agent: string }[]) {
    jobs += d.query('DELETE FROM agent_jobs WHERE agent=? AND started_at < ?').run(agent, t - RETENTION.agentJobsDays * DAY).changes;
  }
  let candles = 0;
  for (const { instrument, tf } of d.query('SELECT DISTINCT instrument, tf FROM candles_cache').all() as { instrument: string; tf: string }[]) {
    const days = RETENTION.candleDays[tf];
    if (days) candles += d.query('DELETE FROM candles_cache WHERE instrument=? AND tf=? AND t < ?').run(instrument, tf, t - days * DAY).changes;
  }
  const backtests = d.query(`DELETE FROM backtests WHERE kind='walkforward' AND ts < ?1
    AND id NOT IN (SELECT b.id FROM backtests b JOIN (SELECT strategy_id, instrument, MAX(ts) AS mts FROM backtests WHERE kind='walkforward' GROUP BY strategy_id, instrument) m
      ON b.kind='walkforward' AND b.strategy_id=m.strategy_id AND b.instrument IS m.instrument AND b.ts=m.mts)
    AND id NOT IN (SELECT json_extract(evidence, '$.backtestId') FROM proposals WHERE json_valid(evidence) AND json_extract(evidence, '$.backtestId') IS NOT NULL)`)
    .run(t - RETENTION.walkForwardDays * DAY).changes;
  // hourly funding is only read over a position's or shadow trade's life, so half a year is plenty
  const funding = d.query('DELETE FROM funding_rates WHERE t < ?').run(t - RETENTION.fundingDays * DAY).changes;
  return { jobs, candles, backtests, funding };
}

export type DB = Database;
let db: Database | null = null;

export function openDb(path = process.env.AXON_DB ?? 'data/axon.db'): { db: Database; version: number; migrated: number } {
  if (path !== ':memory:') {
    mkdirSync(dirname(path), { recursive: true });
  }
  const existed = path !== ':memory:' && existsSync(path);
  const d = new Database(path, { create: true });
  d.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;');
  d.exec('CREATE TABLE IF NOT EXISTS schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER)');
  const cur = (d.query('SELECT MAX(version) AS v FROM schema_migrations').get() as { v: number | null }).v ?? 0;
  let migrated = 0;
  if (cur < MIGRATIONS.length && existed && cur > 0) {
    const backup = `${path}.pre-v${MIGRATIONS.length}.bak`;
    d.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    copyFileSync(path, backup);
    log('info', 'db', `backup written before migration: ${backup}`);
  }
  for (let v = cur + 1; v <= MIGRATIONS.length; v++) {
    d.transaction(() => {
      d.exec(MIGRATIONS[v - 1]);
      d.query('INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)').run(v, Date.now());
    })();
    migrated++;
  }
  db = d;
  return { db: d, version: MIGRATIONS.length, migrated };
}

export function getDb(): Database {
  if (!db) throw new Error('database not open');
  return db;
}

export function audit(actor: string, action: string, detail: unknown) {
  getDb().query('INSERT INTO audit_log (ts, actor, action, detail) VALUES (?, ?, ?, ?)').run(Date.now(), actor, action, JSON.stringify(detail ?? null));
}

export function getSetting<T>(key: string, fallback: T): T {
  const r = getDb().query('SELECT value FROM settings WHERE key = ?').get(key) as { value: string } | null;
  return r ? (JSON.parse(r.value) as T) : fallback;
}
export function setSetting(key: string, value: unknown) {
  getDb().query('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value').run(key, JSON.stringify(value));
}

export const j = (x: unknown) => JSON.stringify(x ?? null);
export const pj = <T = any>(s: string | null | undefined, fallback: T = null as T): T => {
  if (!s) return fallback;
  try { return JSON.parse(s) as T; } catch { return fallback; }
};
