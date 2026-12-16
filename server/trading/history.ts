// Long price history for research (scripts/fetch-history.ts fills it): a year of 5m and 15m bars and two years of 1h
// bars per coin, in data/history.db. Research and the deep-evidence check read it; the live engine reads only the
// hourly bars, for the market breadth gate (market-gate.ts) and the setups-per-day replay (setups.ts).
import { Database } from 'bun:sqlite';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Candle } from '../../shared/types';
import { ASSET_IDS } from '../core/registry';

export const HISTORY_DB = process.env.AXON_HISTORY_DB ?? join(import.meta.dir, '..', '..', 'data', 'history.db');
/** Every coin AXON trades: the long-history test covers exactly the live universe. */
export const HISTORY_COINS = ASSET_IDS;

let ro: Database | null = null;
export function openHistory(readonly = true): Database {
  if (readonly) {
    if (!ro) { ro = new Database(HISTORY_DB, { readonly: true }); ro.exec('PRAGMA busy_timeout=15000'); }
    return ro;
  }
  const db = new Database(HISTORY_DB, { create: true });
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('PRAGMA busy_timeout=15000');
  db.exec('CREATE TABLE IF NOT EXISTS bars (asset TEXT NOT NULL, tf TEXT NOT NULL, t INTEGER NOT NULL, o REAL, h REAL, l REAL, c REAL, v REAL, PRIMARY KEY (asset, tf, t)) WITHOUT ROWID');
  return db;
}

export const historyAvailable = () => existsSync(HISTORY_DB);

/** Closed bars for one coin and timeframe, oldest first. */
export function loadHistory(asset: string, tf: string, from = 0, to = Number.MAX_SAFE_INTEGER): Candle[] {
  if (!historyAvailable()) return [];
  return (openHistory().query('SELECT t, o, h, l, c, v FROM bars WHERE asset=? AND tf=? AND t>=? AND t<? ORDER BY t').all(asset, tf, from, to) as Candle[])
    .map((c) => ({ ...c, complete: true }));
}

/** Coins with history for a timeframe, and the span covered. */
export function historyCoverage(tf: string): { asset: string; n: number; from: number; to: number }[] {
  if (!historyAvailable()) return [];
  // only coins AXON trades (the file can also hold candidates that were checked and not added)
  return (openHistory().query('SELECT asset, COUNT(*) n, MIN(t) "from", MAX(t) "to" FROM bars WHERE tf=? GROUP BY asset').all(tf) as any[])
    .filter((r) => HISTORY_COINS.includes(r.asset));
}
