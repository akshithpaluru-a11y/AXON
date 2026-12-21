// Funding for past hours comes from Kraken's published hourly rates (funding_rates), which survive restarts. The
// in-memory 1-minute samples cover only the hours since the last restart; an hour found in neither is priced at the
// latest rate and reported as unknown instead of being passed off as real.
import { afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { openDb, getDb } from '../server/core/db';
import { fundingSum } from '../server/trading/shadow';
import { perps, perpHistory, loadFundingHistory, storeFundingRates, type PerpState } from '../server/adapters/krakenfut';
import { perpFor } from '../server/core/registry';
import { paper, type Position } from '../server/trading/paper';

const H = 3_600_000;
const T0 = Date.UTC(2026, 11, 10, 0, 0, 0); // an hour start
const perp = perpFor('ETH')!;
const sample = (t: number, funding: number) => ({ t, oi: 0, funding, mark: 0, basis: 0 });
const live = (rate: number): PerpState => ({
  instrumentId: perp.id, asset: 'ETH', symbol: perp.native, mark: 0, index: 0, last: 0, bid: 0, ask: 0, fundingRelHourly: rate,
  fundingRelHourlyPred: null, openInterest: 0, oiUsd: 0, vol24hUsd: 0, change24h: 0, basis: 0, suspended: false, ts: 0, lastTradeTs: null,
});
/** 48 distinct hourly rates for the hour starts T0+1h ... T0+48h. */
const RATES = Array.from({ length: 48 }, (_, i) => ({ t: T0 + (i + 1) * H, rel: (i % 2 ? -1 : 1) * (i + 1) * 1e-6 }));

beforeAll(() => { openDb(':memory:'); });
afterEach(() => {
  getDb().exec('DELETE FROM funding_rates');
  perpHistory.delete(perp.id);
  perps.delete(perp.id);
});

describe('fundingSum reads stored hourly rates', () => {
  test('a 48 h window sums the stored rates, whatever the in-memory samples say', () => {
    expect(storeFundingRates(perp.native, RATES)).toBe(48);
    const expected = RATES.reduce((a, r) => a + r.rel, 0);
    // No samples at all (just restarted), then samples that cover the window with a wrong rate, then a different live rate.
    expect(fundingSum('ETH', T0 + 600_000, T0 + 48 * H + 600_000)).toEqual({ sum: expected, known: true });
    perpHistory.set(perp.id, [sample(T0 - H, 0.01), sample(T0 + 24 * H, 0.02)]);
    perps.set(perp.id, live(0.03));
    const f = fundingSum('ETH', T0 + 600_000, T0 + 48 * H + 600_000);
    expect(f.known).toBe(true);
    expect(f.sum).toBeCloseTo(expected, 15);
  });

  test('an open paper position held 48 h is charged each stored hourly rate on its entry notional', () => {
    const last = Math.floor(Date.now() / H) * H;
    // 48 distinct rates for the hours held, plus zero-rate hours ahead in case the clock crosses an hour mid-test
    const held = Array.from({ length: 48 }, (_, i) => ({ t: last - (47 - i) * H, rel: (i + 1) * 1e-6 * (i % 3 ? 1 : -2) }));
    storeFundingRates(perp.native, [...held, { t: last + H, rel: 0 }, { t: last + 2 * H, rel: 0 }]);
    perpHistory.set(perp.id, [sample(Date.now() - 60_000, 0.05)]); // a fresh restart's samples: one recent, wrong for the past
    perps.set(perp.id, live(0.05));
    const pos = (side: 'long' | 'short'): Position => ({
      id: 'x', instrument: 'coinbase:ETH-USD', asset: 'ETH', side, qty: 1.13887904314762, entry_price: 1530.2, opened_at: last - 48 * H + 600_000,
      stop: 0, take_profit: 0, time_stop_at: 0, strategy: 's@1', agent: 'a', fees: 0, status: 'open', mfe: 0, mae: 0, entry_order_id: 'o',
    });
    const notional = 1530.2 * 1.13887904314762;
    const expected = held.reduce((a, r) => a + r.rel * notional, 0);
    expect(paper.accruedCarry(pos('long'))).toBeCloseTo(expected, 10);
    expect(paper.accruedCarry(pos('short'))).toBeCloseTo(-expected, 10);
  });

  test('hours not published yet fall back to the samples this process saw', () => {
    storeFundingRates(perp.native, RATES.slice(0, 46)); // the last two hours are not in the table
    perpHistory.set(perp.id, [sample(T0 + 46 * H + 60_000, 5e-5), sample(T0 + 47 * H, 7e-5)]);
    perps.set(perp.id, live(9e-5));
    const f = fundingSum('ETH', T0 + 600_000, T0 + 48 * H + 600_000);
    expect(f.known).toBe(true);
    expect(f.sum).toBeCloseTo(RATES.slice(0, 46).reduce((a, r) => a + r.rel, 0) + 7e-5 + 7e-5, 15); // the last sample at or before each hour
  });

  test('an hour missing everywhere is priced at the latest rate and reported as unknown', () => {
    storeFundingRates(perp.native, RATES.filter((_, i) => i !== 10)); // hour T0+11h lost: not published, from before the restart
    perpHistory.set(perp.id, [sample(T0 + 40 * H, 2e-5)]);
    perps.set(perp.id, live(3e-5));
    const f = fundingSum('ETH', T0 + 600_000, T0 + 48 * H + 600_000);
    expect(f.known).toBe(false);
    expect(f.sum).toBeCloseTo(RATES.reduce((a, r) => a + r.rel, 0) - RATES[10].rel + 3e-5, 15);
  });

  test('no hour boundary crossed costs nothing; a coin without a perp is unknown', () => {
    expect(fundingSum('ETH', T0 + 60_000, T0 + 30 * 60_000)).toEqual({ sum: 0, known: true });
    expect(fundingSum('NOPE', T0, T0 + 5 * H)).toEqual({ sum: 0, known: false });
  });

  test('published rates replace a stored live rate for the same hour, rounded to the hour start', () => {
    getDb().query('INSERT INTO funding_rates (symbol, t, rate) VALUES (?, ?, ?)').run(perp.native, T0 + H, 1);
    storeFundingRates(perp.native, [{ t: T0 + H + 1, rel: 2e-6 }, { t: T0 + 2 * H, rel: Number.NaN }]);
    expect(getDb().query('SELECT t, rate FROM funding_rates WHERE symbol=?').all(perp.native)).toEqual([{ t: T0 + H, rate: 2e-6 }]);
  });
});

describe('loadFundingHistory', () => {
  test('stores what the fetcher returns for each perp and survives a failing one', async () => {
    const calls: string[] = [];
    const r = await loadFundingHistory({
      symbols: [perp.native, 'PF_BADUSD'],
      fetcher: async (s) => { calls.push(s); if (s === 'PF_BADUSD') throw new Error('HTTP 400'); return RATES; },
    });
    expect(calls).toEqual([perp.native, 'PF_BADUSD']);
    expect(r.stored).toBe(48);
    expect(r.failed).toEqual(['PF_BADUSD (HTTP 400)']);
    expect(fundingSum('ETH', T0, T0 + 48 * H).sum).toBeCloseTo(RATES.reduce((a, r) => a + r.rel, 0), 15);
  });

  test('the hourly pass skips perps whose last day is complete', async () => {
    const cur = Math.floor(Date.now() / H) * H; // the hour under way does not count: the live poll fills it
    storeFundingRates(perp.native, Array.from({ length: 24 }, (_, i) => ({ t: cur - (i + 1) * H, rel: 1e-6 })));
    const calls: string[] = [];
    await loadFundingHistory({ symbols: [perp.native, perpFor('BTC')!.native], onlyGaps: true, fetcher: async (s) => { calls.push(s); return []; } });
    expect(calls).toEqual([perpFor('BTC')!.native]);
  });
});
