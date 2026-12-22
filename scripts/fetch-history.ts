// Long price history for research: a year of 5m bars (15m built from them) and two years of 1h bars for every coin
// AXON trades, from Coinbase Exchange's public candles endpoint (no credentials). Writes data/history.db, separate from
// the live database so research never contends with trading. Incremental: rerun to top it up.
//   bun scripts/fetch-history.ts [days5m=365] [days1h=730] [--coins A,B] [--tf 1h|5m]
// Older years, for testing on prices the bot was never tuned on, go to their own file (the live bot reads history.db):
//   AXON_HISTORY_DB=data/history-old.db bun scripts/fetch-history.ts --tf 1h --from 2020-07-01 --until 2024-12-17
import { Database } from 'bun:sqlite';
import { HISTORY_COINS, HISTORY_DB, openHistory } from '../server/trading/history';

const flag = (k: string) => { const i = process.argv.indexOf(k); return i >= 0 ? process.argv[i + 1] : undefined; };
const pos = process.argv.slice(2).filter((x, i, a) => !x.startsWith('--') && !a[i - 1]?.startsWith('--'));
const DAYS_5M = Number(pos[0] ?? 365), DAYS_1H = Number(pos[1] ?? 730);
const COINS = flag('--coins')?.split(',').map((x) => x.trim().toUpperCase()).filter(Boolean) ?? HISTORY_COINS;
const ONLY_TF = flag('--tf');
const dateFlag = (k: string) => { const v = flag(k); if (!v) return null; const t = Date.parse(v); if (Number.isNaN(t)) throw new Error(`${k} ${v} is not a date`); return t; };
const FROM = dateFlag('--from'), UNTIL = dateFlag('--until');
if ((FROM || UNTIL) && !process.env.AXON_HISTORY_DB) throw new Error('--from/--until need AXON_HISTORY_DB: data/history.db is the live bot\'s and must keep its own span');
const db: Database = openHistory(false);
const ins = db.query('INSERT OR REPLACE INTO bars (asset, tf, t, o, h, l, c, v) VALUES (?,?,?,?,?,?,?,?)');
// Before a coin was listed Coinbase returns no candles: remember how far back was asked and came back empty, so a
// top-up does not ask again every day.
db.exec('CREATE TABLE IF NOT EXISTS floors (asset TEXT NOT NULL, tf TEXT NOT NULL, t INTEGER NOT NULL, PRIMARY KEY (asset, tf))');
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** First day with a candle, from daily bars (300 days a request), so years before a listing cost a few requests. Null if there are none. */
async function firstDay(asset: string, start: number, end: number): Promise<number | null> {
  const day = 86_400_000;
  for (let s = Math.floor(start / day) * day; s < end; s += 300 * day) {
    const rows = await candles(asset, 86_400, s, Math.min(end, s + 300 * day));
    if (!rows) return start; // could not tell: ask for everything
    if (rows.length) return Math.max(start, Math.min(...rows.map((x) => x[0] * 1000)));
    await sleep(170);
  }
  return null;
}
/** One request, retried. Null when Coinbase refuses it or never answers. Rows: [time, low, high, open, close, volume], newest first. */
async function candles(asset: string, g: number, s: number, e: number): Promise<number[][] | null> {
  for (let tries = 0; tries < 6; tries++) {
    try {
      // a request that never answers would hang the whole refresh (nothing else is re-checked while it runs)
      const r = await fetch(`https://api.exchange.coinbase.com/products/${asset}-USD/candles?granularity=${g}&start=${new Date(s).toISOString()}&end=${new Date(e).toISOString()}`,
        { headers: { 'user-agent': 'axon-research' }, signal: AbortSignal.timeout(30_000) });
      if (r.status === 429 || r.status >= 500) { await sleep(1000 * (tries + 1)); continue; }
      return r.ok ? ((await r.json()) as number[][]) : null;
    } catch { await sleep(1000 * (tries + 1)); }
  }
  return null;
}

async function fetchTf(asset: string, tf: '5m' | '1h', days: number) {
  const g = tf === '5m' ? 300 : 3600, ms = g * 1000, step = ms * 300;
  const end = Math.floor(Math.min(UNTIL ?? Infinity, Date.now()) / ms) * ms;
  const floor = (db.query('SELECT t FROM floors WHERE asset=? AND tf=?').get(asset, tf) as { t: number } | null)?.t ?? 0;
  let start = Math.max(FROM ?? end - days * 86_400_000, floor);
  const have = db.query('SELECT MIN(t) mn, MAX(t) mx, COUNT(*) n FROM bars WHERE asset=? AND tf=?').get(asset, tf) as { mn: number; mx: number; n: number };
  let n = 0, fails = 0, emptyUntil: number | null = null, seen = false;
  if (!have.n) {
    const first = await firstDay(asset, start, end);
    if (first === null) return { n, fails };
    const skip = Math.floor((first - start) / step) * step; // keep the same request grid
    if (skip > 0) emptyUntil = start += skip; // nothing before this: remembered below, so a top-up does not ask again
  }
  for (let s = start; s < end; s += step) {
    const e = Math.min(end, s + step);
    if (have.n && s >= have.mn && e <= have.mx + ms) continue; // already stored
    const rows = await candles(asset, g, s, e);
    if (!rows) fails++;
    else {
      if (rows.length) seen = true;
      else if (!seen && !have.n) emptyUntil = e; // nothing yet: before the listing
      db.transaction(() => {
        for (const x of rows) { const t = x[0] * 1000; if (t >= s && t < e && t + ms <= end) { ins.run(asset, tf, t, x[3], x[2], x[1], x[4], x[5]); n++; } }
      })();
    }
    await sleep(170); // ~6 requests a second, under Coinbase's public limit
  }
  if (emptyUntil && seen && !fails) db.query('INSERT OR REPLACE INTO floors (asset, tf, t) VALUES (?,?,?)').run(asset, tf, emptyUntil);
  return { n, fails };
}

/** 15m bars from complete groups of three 5m bars (a group with a missing 5m bar is skipped, never guessed). */
function build15m(asset: string) {
  const rows = db.query("SELECT t, o, h, l, c, v FROM bars WHERE asset=? AND tf='5m' ORDER BY t").all(asset) as { t: number; o: number; h: number; l: number; c: number; v: number }[];
  const M15 = 900_000;
  let n = 0;
  db.transaction(() => {
    for (let i = 0; i + 2 < rows.length; ) {
      const a = rows[i];
      if (a.t % M15 !== 0) { i++; continue; }
      const b = rows[i + 1], c = rows[i + 2];
      if (b.t !== a.t + 300_000 || c.t !== a.t + 600_000) { i++; continue; }
      ins.run(asset, '15m', a.t, a.o, Math.max(a.h, b.h, c.h), Math.min(a.l, b.l, c.l), c.c, a.v + b.v + c.v);
      n++; i += 3;
    }
  })();
  return n;
}

const t0 = Date.now();
for (const a of COINS) {
  const none = { n: 0, fails: 0 };
  const f5 = ONLY_TF && ONLY_TF !== '5m' ? none : await fetchTf(a, '5m', DAYS_5M);
  const f1 = ONLY_TF && ONLY_TF !== '1h' ? none : await fetchTf(a, '1h', DAYS_1H);
  const n15 = f5.n ? build15m(a) : 0;
  const c = db.query("SELECT tf, COUNT(*) n, MIN(t) mn FROM bars WHERE asset=? GROUP BY tf").all(a) as any[];
  console.log(a, `+5m ${f5.n} +1h ${f1.n} 15m ${n15}`, f5.fails + f1.fails ? `fails ${f5.fails + f1.fails}` : '',
    c.map((x) => `${x.tf}:${x.n} from ${new Date(x.mn).toISOString().slice(0, 10)}`).join(' '), `${Math.round((Date.now() - t0) / 1000)}s`);
}
db.exec('PRAGMA wal_checkpoint(TRUNCATE)'); // fold the write-ahead log in, so many readers can open the file at once
console.log('done', HISTORY_DB);
