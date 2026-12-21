// The bar loop's catch-up: a bar whose fetch failed at its close (internet drop) is fetched again within a minute of
// the network coming back and gets exactly one close event, instead of waiting for the next boundary and never being
// evaluated (Dec 17, 22:00 UTC). Candles come from a stub, so no network; time is passed to each pass directly.
import { describe, expect, test } from 'bun:test';
import type { Candle } from '../shared/types';
import { tfMs, type Timeframe } from '../shared/timeframes';
import { barBus, barRefresher, bars, type CandleFetcher } from '../server/analytics/bars';

const M = 60_000;
const at = (h: number, m: number, s = 3) => Date.UTC(2026, 11, 17, h, m, s);

/** A fake venue: one flat candle per bucket in [start, end). `fail` decides per call whether it throws. */
function venue(fail: (tf: Timeframe, t: number) => boolean, hide?: (c: Candle, tf: Timeframe, t: number) => boolean) {
  const calls: { tf: Timeframe; t: number }[] = [];
  let clock = 0;
  const get: CandleFetcher = async (_a, tf, start, end) => {
    calls.push({ tf, t: clock });
    if (fail(tf, clock)) throw new Error('network down');
    const out: Candle[] = [];
    for (let t = start; t < end; t += tfMs(tf)) out.push({ t, o: 1, h: 1, l: 1, c: 1, v: 1 });
    return hide ? out.filter((c) => !hide(c, tf, clock)) : out;
  };
  return { get, calls, setClock: (t: number) => { clock = t; } };
}

function closes(asset: string) {
  const ev: { tf: Timeframe; barT: number; at: number }[] = [];
  let clock = 0;
  const off = barBus.on('close', (e) => { if (e.asset === asset) ev.push({ tf: e.tf, barT: e.bar.t, at: clock }); });
  return { ev, off, setClock: (t: number) => { clock = t; } };
}

async function run(tick: (t: number) => Promise<void>, clocks: ((t: number) => void)[], from: number, to: number, step = M) {
  for (let t = from; t <= to; t += step) { for (const c of clocks) c(t); await tick(t); }
}

describe('bar loop catch-up', () => {
  test('a 1h bar missed during an outage is emitted once when the network returns mid-hour', async () => {
    const A = 'CATCHA';
    const v = venue((_tf, t) => t >= at(22, 0) && t < at(22, 5)); // everything fails from 22:00:03 to 22:04:03
    const c = closes(A);
    const tick = barRefresher([A], v.get);
    await run(tick, [v.setClock, c.setClock], at(21, 0), at(21, 0)); // first pass loads every series
    c.ev.length = 0; v.calls.length = 0;
    await run(tick, [v.setClock, c.setClock], at(21, 1), at(23, 0));
    c.off();

    const hourly = c.ev.filter((e) => e.tf === '1h');
    expect(hourly).toEqual([
      { tf: '1h', barT: Date.UTC(2026, 11, 17, 21), at: at(22, 5) }, // the missed bar, late but once
      { tf: '1h', barT: Date.UTC(2026, 11, 17, 22), at: at(23, 0) }, // the next one on its own boundary
    ]);
    // no bar of any timeframe gets a second close event
    const seen = c.ev.map((e) => `${e.tf}|${e.barT}`);
    expect(new Set(seen).size).toBe(seen.length);
    // the 15m series missed 22:00 too and catches up in the same pass
    expect(c.ev.filter((e) => e.tf === '15m' && e.at === at(22, 5)).map((e) => e.barT)).toEqual([Date.UTC(2026, 11, 17, 21, 45)]);

    const hourlyCalls = v.calls.filter((x) => x.tf === '1h').map((x) => x.t);
    // one try at the boundary; no catch-ups while every fetch fails; one catch-up when the network is back; then
    // nothing until the next boundary
    expect(hourlyCalls).toEqual([at(22, 0), at(22, 5), at(23, 0)]);
    expect(bars(A, '1h').at(-1)?.t).toBe(Date.UTC(2026, 11, 17, 22));
  });

  test('a failing catch-up is retried at most once a minute, and the bar closes once when it lands', async () => {
    const B = 'CATCHB';
    let hourlyDown = false; // only the 1h request fails (the 1m refresh works), so catch-ups do run
    const v = venue((tf) => hourlyDown && tf === '1h');
    const c = closes(B);
    const tick = barRefresher([B], v.get);
    await run(tick, [v.setClock, c.setClock], at(21, 0), at(21, 59));
    c.ev.length = 0; v.calls.length = 0;
    hourlyDown = true;
    for (const t of [at(22, 0), at(22, 1), at(22, 1, 40), at(22, 2), at(22, 2, 30)]) { v.setClock(t); c.setClock(t); await tick(t); }
    expect(v.calls.filter((x) => x.tf === '1h').map((x) => x.t)).toEqual([at(22, 0), at(22, 1), at(22, 2)]);
    expect(c.ev.filter((e) => e.tf === '1h')).toEqual([]);

    hourlyDown = false;
    for (const t of [at(22, 3), at(22, 3, 40), at(22, 4), at(22, 10)]) { v.setClock(t); c.setClock(t); await tick(t); }
    c.off();
    expect(c.ev.filter((e) => e.tf === '1h')).toEqual([{ tf: '1h', barT: Date.UTC(2026, 11, 17, 21), at: at(22, 3) }]);
    expect(v.calls.filter((x) => x.tf === '1h' && x.t > at(22, 3)).length).toBe(0); // caught up: no more fetches
  });

  test('a bar the venue had not published yet at the boundary gets its close a minute later', async () => {
    const C = 'CATCHC';
    // the venue publishes a candle only 10 s after it closes: the boundary pass (+3 s) never sees the new bar
    const v = venue(() => false, (k, tf, t) => t - (k.t + tfMs(tf)) < 10_000);
    const c = closes(C);
    const tick = barRefresher([C], v.get);
    await run(tick, [v.setClock, c.setClock], at(21, 0), at(21, 59));
    c.ev.length = 0;
    await run(tick, [v.setClock, c.setClock], at(22, 0), at(22, 3));
    c.off();
    expect(c.ev.filter((e) => e.tf === '1h')).toEqual([{ tf: '1h', barT: Date.UTC(2026, 11, 17, 21), at: at(22, 1) }]);
  });
  test('timer jitter does not push a catch-up back a minute (ticks 59.999 s apart still count as a new minute)', async () => {
    const C = 'CATCHD';
    const v = venue(() => false, (k, tf, t) => t - (k.t + tfMs(tf)) < 10_000);
    const c = closes(C);
    const tick = barRefresher([C], v.get);
    await run(tick, [v.setClock, c.setClock], at(21, 0), at(21, 59));
    c.ev.length = 0;
    // the boundary tick lands 9 ms late, the next one 8 ms late: a raw-time limiter would skip the second
    for (const t of [at(22, 0) + 9, at(22, 1) + 8]) { v.setClock(t); c.setClock(t); await tick(t); }
    c.off();
    expect(c.ev.filter((e) => e.tf === '1h').map((e) => e.at)).toEqual([at(22, 1) + 8]);
  });
});
