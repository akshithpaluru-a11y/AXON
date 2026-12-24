// Comparing a coin's price across venues (features.ts). Dec 24 2026: Binance.US sends a fresh ticker for a coin nobody
// has traded there for hours, with that old trade as its "last". It must not read as the venues disagreeing.
import { beforeEach, describe, expect, test } from 'bun:test';
import { openDb } from '../server/core/db';
import { hub } from '../server/market/hub';
import { computeFeatures, venuePrice } from '../server/analytics/features';
import { primaryId, spotFor } from '../server/core/registry';
import { scoreSignal } from '../server/agents/trading-agents';
import { shared } from '../server/agents/state';

const CB = primaryId('UNI'), BN = spotFor('UNI', 'binanceus')!.id;
const book = (id: string, bid: number, ask: number, ts = Date.now()) => hub.onBook({ instrumentId: id, valid: true, ts, bids: [{ p: bid, s: 5_000 }], asks: [{ p: ask, s: 5_000 }] });
const ticker = (id: string, last: number, bid: number | null, ask: number | null, ts = Date.now()) =>
  hub.onTicker({ instrumentId: id, last, bid, ask, open24h: last, high24h: last, low24h: last, vol24h: 1, ts, source: 'test' });

describe('a venue without a book', () => {
  beforeEach(() => { openDb(':memory:'); hub.books.clear(); hub.tickers.clear(); book(CB, 4.422, 4.424); });

  test('is compared by its bid and ask, not by its last trade', () => {
    ticker(BN, 4.485, 4.42, 4.424); // the real case: last 140 bps above Binance.US's own quotes
    expect(venuePrice(BN)).toBeCloseTo(4.422, 9);
    expect(Math.abs(computeFeatures('UNI').venueDevBps.binanceus)).toBeLessThan(5);
  });
  test('still counts as disagreeing when its quotes really are away', () => {
    ticker(BN, 4.423, 4.47, 4.48);
    expect(computeFeatures('UNI').venueDevBps.binanceus).toBeGreaterThan(100);
  });
  test('is left out when it has no two-sided quote, or an old one', () => {
    for (const [bid, ask, ts] of [[null, 4.42, Date.now()], [4.42, null, Date.now()], [4.43, 4.42, Date.now()], [4.42, 4.424, Date.now() - 31_000]] as const) {
      hub.tickers.clear(); // a ticker without one side keeps the side it had before
      ticker(BN, 4.485, bid, ask, ts);
      expect(venuePrice(BN)).toBeNull();
      expect(computeFeatures('UNI').venueDevBps).toEqual({});
    }
  });
  test('is left out when its quote is too wide to judge a 25 bps gap', () => {
    book(CB, 0.7553, 0.7563); // TRUMP on Dec 24: Coinbase sat inside the Binance.US quote, 30 bps from its middle
    ticker(BN, 0.75, 0.75, 0.757);
    expect(venuePrice(BN)).toBeNull();
    expect(computeFeatures('UNI').venueDevBps).toEqual({});
    ticker(BN, 0.75, 0.7535, 0.757); // 46 bps wide: used
    expect(venuePrice(BN)).toBeCloseTo(0.75525, 9);
  });
  test('a venue with a live book uses the middle of the book', () => {
    ticker(CB, 9, 9, 9);
    expect(venuePrice(CB)).toBeCloseTo(4.423, 9);
  });

  test('an old Binance.US trade no longer costs a signal its 10 points', () => {
    const f = (last: number, bid: number, ask: number) => { ticker(BN, last, bid, ask); return { ...computeFeatures('UNI'), quality: 'ok' as const, issues: [], imbalance50: 0, spreadBps: 2, volZ5m: 0 }; };
    shared.regimes.set('UNI', { trend: 'range' } as any); shared.tech.delete('UNI');
    const score = () => scoreSignal('UNI', { regimes: ['range'] }, 'short').score;
    shared.features.set('UNI', f(4.2376, 4.42, 4.424)); // Dec 22: the frozen price was about 4.24
    expect(score()).toBe(65);
    shared.features.set('UNI', f(4.2376, 4.23, 4.24)); // really 420 bps away
    expect(score()).toBe(55);
    shared.features.delete('UNI'); shared.regimes.delete('UNI');
  });
});
