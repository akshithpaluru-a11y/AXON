// Prices for a list of coins with no hindsight in it: the 40 most traded coins as anyone could have named them on each day
// since 2017, coins that later died included. Every other history file here holds coins picked later, which flatters any
// rule that buys. Source: Binance's public market-data API (no key), every coin ever quoted in USDT there, 200-odd of them
// since dropped. Stablecoins, other currencies, gold, wrapped copies, leveraged tokens and tokenized stocks are left out.
//   1. daily bars for all of them (tf 1d)       2. hourly bars (tf 1h) for each coin while it was among the 40 most traded
//      by dollar volume over the 30 days before, from 65 days earlier (the bot's 50-day average needs them) to 23 days after
//      (a trade held for a week may run three)
// v is dollar volume / close, so close x v gives the dollars traded.
//   bun scripts/fetch-fair.ts          data/history-binance.db, about 10 minutes the first time; run again to resume or extend
import { Database } from 'bun:sqlite';
import { join } from 'node:path';
import { isStock } from './lib/old-prices';

const H = 3_600_000, DAY = 24 * H, API = 'https://data-api.binance.vision/api/v3', LIST = 40, START = Date.UTC(2017, 7, 17), END = Math.floor(Date.now() / H) * H;
const NOT_COINS = new Set('USDC,TUSD,PAX,USDP,BUSD,USDS,USDSB,USDSOLD,SUSD,UST,USTC,DAI,FDUSD,AEUR,EUR,EURI,GBP,AUD,TRY,BRL,BIDR,IDRT,UAH,RUB,NGN,USD1,XUSD,BFUSD,USDE,RLUSD,USDD,U,FRAX,PAXG,XAUT,WBTC,WBETH,BNSOL,RWUSD,KGST'.split(','));
const db = new Database(join(import.meta.dir, '..', 'data', 'history-binance.db'), { create: true });
db.exec('PRAGMA journal_mode=WAL; PRAGMA busy_timeout=15000; PRAGMA synchronous=NORMAL; CREATE TABLE IF NOT EXISTS bars (asset TEXT NOT NULL, tf TEXT NOT NULL, t INTEGER NOT NULL, o REAL, h REAL, l REAL, c REAL, v REAL, PRIMARY KEY (asset, tf, t)) WITHOUT ROWID; CREATE TABLE IF NOT EXISTS done (asset TEXT, tf TEXT, a INTEGER, z INTEGER, PRIMARY KEY (asset, tf, a, z))');
const put = db.prepare('INSERT OR REPLACE INTO bars VALUES (?,?,?,?,?,?,?,?)');
let requests = 0, stored = 0, failed = 0;

async function get(path: string): Promise<any> {
  for (let k = 0; ; k++) {
    try {
      const r = await fetch(API + path, { signal: AbortSignal.timeout(20_000) }); requests++;
      if (r.status === 429 || r.status === 418) { const s = Number(r.headers.get('retry-after')) || 30; if (r.status === 418 || k > 3) throw new Error(`Binance asked to stop (HTTP ${r.status}, ${s} s)`); await Bun.sleep(s * 1000); continue; }
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      return await r.json();
    } catch (e) { if (k >= 4 || /asked to stop/.test(String(e))) throw e; await Bun.sleep(1000 * 2 ** k); }
  }
}
/** All bars in [a, z), oldest first. Binance skips straight to the first bar after startTime, so gaps cost nothing. */
async function span(asset: string, tf: '1h' | '1d', a: number, z: number) {
  if (db.query('SELECT 1 FROM done WHERE asset=? AND tf=? AND a<=? AND z>=?').get(asset, tf, a, z)) return;
  // the start of this stretch may be here already, from a run that ended sooner
  const had = db.query('SELECT max(z) z FROM done WHERE asset=? AND tf=? AND a<=? AND z>?').get(asset, tf, a, a) as { z: number | null };
  for (let t = had.z ?? a; t < z; ) {
    const k = (await get(`/klines?symbol=${encodeURIComponent(asset)}USDT&interval=${tf}&startTime=${t}&endTime=${z - 1}&limit=1000`)) as any[];
    const rows = k.filter((x) => x[6] < Date.now() && +x[4] > 0); // closed bars only
    db.transaction(() => { for (const x of rows) put.run(asset, tf, x[0], +x[1], +x[2], +x[3], +x[4], +x[7] / +x[4]); })(); stored += rows.length;
    if (k.length < 1000) break;
    t = k[k.length - 1][0] + 1;
  }
  db.query('INSERT OR REPLACE INTO done VALUES (?,?,?,?)').run(asset, tf, a, z);
}
async function all<T>(jobs: T[], f: (x: T) => Promise<void>, label: string) {
  let i = 0, n = 0; const t0 = Date.now();
  await Promise.all(Array.from({ length: 8 }, async () => { while (i < jobs.length) { const j = jobs[i++]; try { await f(j); } catch (e) { if (/asked to stop/.test(String(e))) throw e; failed++; console.log('fails', JSON.stringify(j), String(e).slice(0, 100)); } if (++n % 100 === 0) console.log(`${label} ${n}/${jobs.length}, ${stored} bars, ${requests} requests, ${Math.round((Date.now() - t0) / 1000)} s`); } }));
}

const info = await get('/exchangeInfo?permissions=SPOT&showPermissionSets=false');
const names = new Set<string>(info.symbols.filter((s: any) => s.quoteAsset === 'USDT').map((s: any) => s.baseAsset));
const lever = (x: string) => ([['UP', 'DOWN'], ['BULL', 'BEAR']] as const).some(([a, b]) => (x.endsWith(a) && names.has(x.slice(0, -a.length) + b)) || (x.endsWith(b) && names.has(x.slice(0, -b.length) + a)));
const coins = [...names].filter((x) => !NOT_COINS.has(x) && !lever(x)).sort();
console.log(`${names.size} USDT pairs, ${coins.length} coins`);
const dayEnd = Math.floor(END / DAY) * DAY;
await all(coins, (x) => span(x, '1d', START, dayEnd), 'daily');

// which coins were in the 40, and when (ranked after each day's close)
const byDay = new Map<number, [string, number][]>();
for (const x of coins) {
  if (isStock(x, (db.query("SELECT min(t) t FROM bars WHERE asset=? AND tf='1d'").get(x) as { t: number | null }).t)) continue;
  const r = db.query("SELECT t, c*v d FROM bars WHERE asset=? AND tf='1d' ORDER BY t").all(x) as { t: number; d: number }[];
  let s = 0, j = 0;
  r.forEach((b, i) => { s += b.d; while (r[j].t <= b.t - 30 * DAY) s -= r[j++].d; if (i >= 29) { const v = byDay.get(b.t); if (v) v.push([x, s]); else byDay.set(b.t, [[x, s]]); } });
}
const spans = new Map<string, [number, number][]>();
for (const t of [...byDay.keys()].sort((a, b) => a - b)) for (const [x] of byDay.get(t)!.sort((a, b) => b[1] - a[1]).slice(0, LIST)) {
  const v = spans.get(x) ?? spans.set(x, []).get(x)!, p = v[v.length - 1], a = Math.max(START, t - 65 * DAY), z = Math.min(END, t + 24 * DAY);
  if (p && a <= p[1] + 7 * DAY) p[1] = z; else v.push([a, z]);
}
const jobs = [...spans].flatMap(([x, v]) => v.map(([a, z]) => ({ x, a, z })));
console.log(`${spans.size} coins were ever among the ${LIST} most traded; ${Math.round(jobs.reduce((s, j) => s + (j.z - j.a) / H, 0) / 1e6 * 10) / 10}M hours to fetch`);
await all(jobs, (j) => span(j.x, '1h', j.a, j.z), 'hourly');
db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); db.close();
console.log(`done: ${stored} bars, ${requests} requests, ${failed} failed`);
