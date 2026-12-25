// Daily bars for the stock tests, adjusted for splits and dividends, from Yahoo, cached in data/stocks for 20 hours.
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

const DIR = join(import.meta.dir, '..', '..', 'data', 'stocks');
/** o, h, l and c are adjusted for splits and dividends; raw is the close adjusted for splits only. */
export type Bar = { d: string; o: number; h: number; l: number; c: number; raw: number };

/** Everything Yahoo has, which for a few indexes starts before 1970 (hence the negative start). */
async function download(sym: string): Promise<Bar[]> {
  const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?period1=-1500000000&period2=${Math.floor(Date.now() / 1000)}&interval=1d&events=div,splits&includeAdjustedClose=true`;
  const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
  if (!r.ok) throw new Error(`${sym}: HTTP ${r.status}`);
  const res = ((await r.json()) as any).chart?.result?.[0];
  if (!res?.timestamp) throw new Error(`${sym}: no data`);
  const q = res.indicators.quote[0], adj: (number | null)[] = res.indicators.adjclose?.[0]?.adjclose ?? q.close;
  const out: Bar[] = [];
  for (let i = 0; i < res.timestamp.length; i++) {
    const c = q.close[i], a = adj[i];
    if (c == null || a == null || !(c > 0)) continue;
    const f = a / c, o = (q.open[i] ?? c) * f, h = (q.high[i] ?? c) * f, l = (q.low[i] ?? c) * f;
    // Yahoo stamps a day at the 9:30 New York open, which is the same date in UTC
    out.push({ d: new Date(res.timestamp[i] * 1000).toISOString().slice(0, 10), o, h: Math.max(o, h, a), l: Math.min(o, l, a), c: a, raw: c });
  }
  return out;
}

export async function loadDaily(sym: string, refresh = false): Promise<Bar[]> {
  mkdirSync(DIR, { recursive: true });
  const f = join(DIR, `${sym.replace(/[^A-Z0-9-]/gi, '_')}.json`);
  if (!refresh && existsSync(f) && Date.now() - statSync(f).mtimeMs < 20 * 3_600_000) return JSON.parse(await Bun.file(f).text());
  const b = await download(sym);
  await Bun.write(f, JSON.stringify(b));
  await Bun.sleep(400);
  return b;
}
