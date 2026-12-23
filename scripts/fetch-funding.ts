// What holding a future really cost or paid: every funding payment on Binance's USDT futures since Jan 2020 for the coins in
// data/history-binance.db while they were among the 40 most traded (dropped coins included), for AXON's own coins since 2025,
// and, for coins that reached the twenty most traded, how far the future stood above or below the coin at each midnight UTC. Source: Binance's public archive
// (data.binance.vision, no key), one small zip a coin a month.
//   bun scripts/fetch-funding.ts          data/history-funding.db, a few minutes; run again to resume or extend
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { HISTORY_COINS } from '../server/trading/history';
import { fairPrices } from './lib/old-prices';

const DAY = 86_400_000, FILES = 'https://data.binance.vision/', LISTING = 'https://s3-ap-northeast-1.amazonaws.com/data.binance.vision', ROOT = 'data/futures/um/monthly/';
const FIRST = Date.UTC(2020, 0, 1), now = new Date(), THIS = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1); // the running month has no file yet
const db = new Database(join(import.meta.dir, '..', 'data', 'history-funding.db'), { create: true });
db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=15000; PRAGMA synchronous=NORMAL;
  CREATE TABLE IF NOT EXISTS funding (asset TEXT NOT NULL, t INTEGER NOT NULL, rate REAL NOT NULL, PRIMARY KEY (asset, t)) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS premium (asset TEXT NOT NULL, t INTEGER NOT NULL, p REAL NOT NULL, PRIMARY KEY (asset, t)) WITHOUT ROWID;
  CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, rows INTEGER NOT NULL)`);

async function get(url: string): Promise<Response | null> {
  for (let k = 0; ; k++) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(20_000) });
      if (r.status === 404) return null;
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return r;
    } catch (e) { if (k >= 4) throw e; await Bun.sleep(500 * 2 ** k); }
  }
}
/** The one file inside a zip, read in memory: nothing is unpacked to disk. */
export function unzip(z: Buffer): string {
  let e = z.length - 22; while (e >= 0 && z.readUInt32LE(e) !== 0x06054b50) e--;
  if (e < 0) throw new Error('not a zip');
  const d = z.readUInt32LE(e + 16), method = z.readUInt16LE(d + 10), size = z.readUInt32LE(d + 20), at = z.readUInt32LE(d + 42);
  const from = at + 30 + z.readUInt16LE(at + 26) + z.readUInt16LE(at + 28), raw = z.subarray(from, from + size);
  return (method === 8 ? inflateRawSync(raw) : raw).toString();
}
/** every symbol with funding files */
const symbols = new Set<string>();
for (let marker = ''; ; ) {
  const x = await (await get(`${LISTING}?delimiter=/&prefix=${ROOT}fundingRate/${marker ? `&marker=${encodeURIComponent(marker)}` : ''}`))!.text();
  const p = [...x.matchAll(/<Prefix>([^<]*fundingRate\/([^</]+)\/)<\/Prefix>/g)]; for (const m of p) symbols.add(m[2]);
  if (!/<IsTruncated>true/.test(x) || !p.length) break; marker = p[p.length - 1][1];
}
/** cheap coins trade as a future on a thousand or a million of them; the rate is the same */
const symbolOf = (a: string) => ['', '1000', '1000000'].map((k) => `${k}${a}USDT`).find((s) => symbols.has(s));

const fair = fairPrices(0, 0), jobs: { asset: string; path: string; kind: 'funding' | 'premium' }[] = [], none: string[] = [];
const monthsOf = (asset: string, top: number) => { // months with a day in the top, two before and two after
  const out = new Set<number>();
  for (const b of fair.daily.get(asset) ?? []) if (b.t >= FIRST - 62 * DAY && fair.place(asset, b.t) <= top) { const d = new Date(b.t); for (let k = -2; k <= 2; k++) { const m = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + k, 1); if (m >= FIRST && m < THIS) out.add(m); } }
  return [...out].sort((a, b) => a - b);
};
const since2025: number[] = []; for (let m = Date.UTC(2025, 0, 1); m < THIS; ) { since2025.push(m); const d = new Date(m); m = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1); }
/** LUNA was re-issued in May 2022 and its future came back under another name */
const symAt = (asset: string, s: string, m: number) => (asset === 'LUNA' && m >= Date.UTC(2022, 5, 1) && symbols.has('LUNA2USDT') ? 'LUNA2USDT' : s);
for (const asset of new Set([...fair.daily.keys(), ...HISTORY_COINS])) {
  const months = [...new Set([...monthsOf(asset, 40), ...(HISTORY_COINS.includes(asset) ? since2025 : [])])], s = symbolOf(asset); if (!months.length) continue;
  if (!s) { none.push(asset); continue; }
  const ym = (m: number) => new Date(m).toISOString().slice(0, 7);
  for (const m of months) jobs.push({ asset, kind: 'funding', path: `${ROOT}fundingRate/${symAt(asset, s, m)}/${symAt(asset, s, m)}-fundingRate-${ym(m)}.zip` });
  for (const m of monthsOf(asset, 20)) jobs.push({ asset, kind: 'premium', path: `${ROOT}premiumIndexKlines/${symAt(asset, s, m)}/1d/${symAt(asset, s, m)}-1d-${ym(m)}.zip` });
}
const done = new Set((db.query('SELECT path FROM files').all() as { path: string }[]).map((r) => r.path)), todo = jobs.filter((j) => !done.has(j.path));
console.log(`${symbols.size} futures listed; ${jobs.length} monthly files wanted, ${todo.length} still to get; no future ever for ${none.length} coins: ${none.join(' ')}`);
const putF = db.prepare('INSERT OR REPLACE INTO funding VALUES (?,?,?)'), putP = db.prepare('INSERT OR REPLACE INTO premium VALUES (?,?,?)'), mark = db.prepare('INSERT OR REPLACE INTO files VALUES (?,?)');
let i = 0, got = 0, missing = 0, failed = 0; const t0 = Date.now();
await Promise.all(Array.from({ length: 24 }, async () => {
  while (i < todo.length) {
    const j = todo[i++];
    try {
      const r = await get(FILES + j.path); if (!r) { missing++; continue; } // not listed yet, or already dropped, that month
      const rows = unzip(Buffer.from(await r.arrayBuffer())).trim().split('\n').map((l) => l.split(',')).filter((c) => /^\d+$/.test(c[0]));
      db.transaction(() => { for (const c of rows) {
        if (j.kind === 'funding') { const v = Number(c[2]); if (Number.isFinite(v)) putF.run(j.asset, Math.round(Number(c[0]) / 60_000) * 60_000, v); }
        else { const v = Number(c[4]); if (Number.isFinite(v)) putP.run(j.asset, Number(c[0]) + DAY, v); } // the day's last reading, at its closing midnight
      } mark.run(j.path, rows.length); })(); got++;
    } catch (e) { failed++; if (failed <= 5) console.log('fails', j.path, String(e)); }
  }
}));
db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
console.log(`${got} files stored, ${missing} not there, ${failed} failed, ${Math.round((Date.now() - t0) / 1000)} s; ${(db.query('SELECT count(*) n FROM funding').get() as any).n} funding payments, ${(db.query('SELECT count(*) n FROM premium').get() as any).n} premium readings`);
db.close();
