// Shared by the intraday tests (daytrade-test.ts, options-test.ts): Alpaca 5-minute stock bars with a 20-hour file
// cache, the exchange calendar, and grouping bars into regular-hours sessions in New York minutes.
import { existsSync, mkdirSync, statSync } from 'node:fs';
import { join } from 'node:path';

export const INTRADAY_DIR = join(import.meta.dir, '..', '..', 'data', 'stocks', 'intraday');
const CAL_START = '2016-01-01';
const FRESH_MS = 20 * 3_600_000;

export type Raw = [number, number, number, number, number, number, number]; // t (s), o, h, l, c, v, vw
export type Bar = { m: number; o: number; h: number; l: number; c: number; v: number; vw: number }; // m: New York minute of day
export type Day = { d: string; bars: Bar[] };

export function alpacaHeaders() {
  const key = process.env.APCA_API_KEY_ID, secret = process.env.APCA_API_SECRET_KEY;
  if (!key || !secret) throw new Error('APCA_API_KEY_ID / APCA_API_SECRET_KEY are not set (run from the AXON folder so Bun loads .env)');
  return { 'APCA-API-KEY-ID': key, 'APCA-API-SECRET-KEY': secret };
}

const fresh = (f: string, refresh: boolean) => !refresh && existsSync(f) && Date.now() - statSync(f).mtimeMs < FRESH_MS;

/** 5-minute SIP bars from `start` to 20 minutes ago (the free plan refuses the latest 15 minutes of SIP).
 *  adjustment 'all' scales history for splits and dividends; 'raw' keeps the prices that actually traded. */
export async function downloadBars(sym: string, start: string, adjustment: 'all' | 'raw'): Promise<Raw[]> {
  const H = alpacaHeaders();
  const end = new Date(Date.now() - 20 * 60_000).toISOString();
  const out: Raw[] = [];
  let page: string | undefined;
  do {
    const u = new URL('https://data.alpaca.markets/v2/stocks/bars');
    for (const [k, v] of Object.entries({ symbols: sym, timeframe: '5Min', start: `${start}T00:00:00Z`, end, feed: 'sip', adjustment, limit: '10000' })) u.searchParams.set(k, v);
    if (page) u.searchParams.set('page_token', page);
    const r = await fetch(u, { headers: H });
    if (!r.ok) throw new Error(`${sym}: HTTP ${r.status} ${await r.text()}`);
    const j: any = await r.json();
    for (const b of j.bars?.[sym] ?? []) out.push([Date.parse(b.t) / 1000, b.o, b.h, b.l, b.c, b.v, b.vw]);
    page = j.next_page_token ?? undefined;
    if (process.stdout.isTTY) process.stdout.write(`\r${sym}: ${out.length} bars`);
    await Bun.sleep(350);
  } while (page);
  console.log(`${sym}: ${out.length} bars downloaded (${adjustment})`);
  return out;
}

/** Cached bars: data/stocks/intraday/SYM-5m.json (adjusted) or SYM-5m-raw.json (as traded). */
export async function loadBars(sym: string, start: string, adjustment: 'all' | 'raw', refresh = false): Promise<Raw[]> {
  mkdirSync(INTRADAY_DIR, { recursive: true });
  const f = join(INTRADAY_DIR, `${sym}-5m${adjustment === 'raw' ? '-raw' : ''}.json`);
  if (fresh(f, refresh)) return JSON.parse(await Bun.file(f).text());
  const b = await downloadBars(sym, start, adjustment);
  await Bun.write(f, JSON.stringify(b));
  return b;
}

/** New York's UTC offset in minutes for a UTC date. Regular hours (13:30-21:00 UTC) never straddle a DST switch. */
const offsets = new Map<string, number>();
const nyFmt = new Intl.DateTimeFormat('en-US', { timeZone: 'America/New_York', hour: '2-digit', hourCycle: 'h23' });
export function nyOffset(utcDate: string) {
  let o = offsets.get(utcDate);
  if (o == null) { o = (Number(nyFmt.format(new Date(`${utcDate}T15:00:00Z`))) - 15) * 60; offsets.set(utcDate, o); }
  return o;
}
/** New York minute of day for a UTC timestamp in ms, with its UTC date. */
export function nyMinute(ms: number): { d: string; m: number } {
  const utc = new Date(ms), d = utc.toISOString().slice(0, 10);
  return { d, m: utc.getUTCHours() * 60 + utc.getUTCMinutes() + nyOffset(d) };
}

/** The exchange calendar (Alpaca): each trading day's closing minute, 960 normally and 780 on half days. */
export async function calendar(refresh = false): Promise<Map<string, number>> {
  mkdirSync(INTRADAY_DIR, { recursive: true });
  const f = join(INTRADAY_DIR, 'calendar.json');
  let rows: { date: string; close: string }[];
  if (fresh(f, refresh)) rows = JSON.parse(await Bun.file(f).text());
  else {
    const r = await fetch(`https://paper-api.alpaca.markets/v2/calendar?start=${CAL_START}&end=${new Date().toISOString().slice(0, 10)}`, { headers: alpacaHeaders() });
    if (!r.ok) throw new Error(`calendar: HTTP ${r.status}`);
    rows = ((await r.json()) as any[]).map((x) => ({ date: x.date, close: x.close }));
    await Bun.write(f, JSON.stringify(rows));
  }
  return new Map(rows.map((x) => { const [h, m] = x.close.split(':').map(Number); return [x.date, h * 60 + m]; }));
}

/** Regular-session days. A day needs its 9:30 bar and most of the session (half days close at 13:00 with 42 bars). */
export function toDays(raw: Raw[], cal: Map<string, number>): Day[] {
  const days: Day[] = [];
  for (const [t, o, h, l, c, v, vw] of raw) {
    const { d, m } = nyMinute(t * 1000);
    const shut = cal.get(d);
    if (shut == null || m < 570 || m >= shut) continue;
    const last = days[days.length - 1];
    const bar = { m, o, h, l, c, v, vw: vw || c };
    if (last?.d === d) last.bars.push(bar); else days.push({ d, bars: [bar] });
  }
  return days.filter((x) => x.bars[0].m === 570 && x.bars.length >= 40);
}
