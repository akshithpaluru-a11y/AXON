import { describe, expect, test } from 'bun:test';
import { familyOf, magnitude, splitFeed } from '../web/src/lib/intel';
import type { Intel } from '../web/src/lib/store';

let n = 0;
const it = (title: string, o: Partial<Intel> = {}): Intel => ({
  id: `i${n++}`, ts: 1_000_000 + n * 60_000, type: 'scanner', severity: 'notice', title, assets: [title.split(' ')[0]],
  source: 'A01 scanner', kind: 'computed', ...o,
});

describe('intel digest', () => {
  test('routine scanner notices fold into families', () => {
    expect(familyOf(it('FET kraken deviates -47.6 bps from venue median'))?.key).toBe('venue');
    expect(familyOf(it('PEPE spread 24.4 bps on Coinbase'))?.key).toBe('spread');
    expect(familyOf(it('BTC perp funding 6.5% annualized'))?.key).toBe('funding');
    expect(familyOf(it('ETH perp OI +5.2% in 4h'))?.key).toBe('oi');
  });

  test('warnings, moves, volume, prints and news stay headlines', () => {
    expect(familyOf(it('FET binanceus deviates 430.8 bps from venue median', { severity: 'warn' }))).toBeNull();
    expect(familyOf(it('ZEC up 4.1% in 15m', { severity: 'warn' }))).toBeNull();
    expect(familyOf(it('FARTCOIN unusual 5m volume (z=3.9)'))).toBeNull();
    expect(familyOf(it('SYRUP trading below 24h low 0.06626'))).toBeNull();
    expect(familyOf(it('BTC-USD BUY $512K print @ 46400', { type: 'large_trade', severity: 'info' }))).toBeNull();
    expect(familyOf(it('Bitcoin developers clash over upgrade', { type: 'news', severity: 'info', assets: [] }))).toBeNull();
  });

  test('magnitude reads the signed number before bps or %', () => {
    expect(magnitude('FET kraken deviates -47.6 bps from venue median')).toEqual({ v: -47.6, unit: 'bps' });
    expect(magnitude('BTC perp funding 6.5% annualized')).toEqual({ v: 6.5, unit: '%' });
    expect(magnitude('ETH perp OI +5.2% in 4h')).toEqual({ v: 5.2, unit: '%' });
    expect(magnitude('SYRUP trading below 24h low 0.06626')).toBeNull();
  });

  test('split keeps order, counts every item once and ranks the biggest reading per coin', () => {
    const feed = [
      it('ZEC up 4.1% in 15m', { severity: 'warn' }),
      it('FET kraken deviates -47.6 bps from venue median'),
      it('FET binanceus deviates 120 bps from venue median'),
      it('DOT coinbase deviates 65.4 bps from venue median'),
      it('PEPE spread 24.4 bps on Coinbase'),
      it('BTC-USD BUY $512K print @ 46400', { type: 'large_trade', severity: 'info' }),
    ];
    const { headlines, digests } = splitFeed(feed);
    expect(headlines.map((h) => h.title)).toEqual(['ZEC up 4.1% in 15m', 'BTC-USD BUY $512K print @ 46400']);
    expect(headlines.length + digests.reduce((s, d) => s + d.items.length, 0)).toBe(feed.length);
    const venue = digests.find((d) => d.family.key === 'venue')!;
    expect(digests[0]).toBe(venue);                                   // largest family first
    expect(venue.items.length).toBe(3);
    expect(venue.assets).toBe(2);
    expect(venue.top).toEqual([{ asset: 'FET', v: 120, unit: 'bps' }, { asset: 'DOT', v: 65.4, unit: 'bps' }]);
  });
});
