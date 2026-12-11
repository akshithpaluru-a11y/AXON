// A feed that keeps failing rests (10 min, doubling to 6 h) instead of being fetched and logged on every poll.
import { afterAll, expect, test } from 'bun:test';
import { openDb } from '../server/core/db';
import { ingestNews, feedRest, feedRestMs, newsStats, FEEDS, FEED_REST_MIN_MS, FEED_REST_MAX_MS } from '../server/agents/news';

const realFetch = globalThis.fetch;
afterAll(() => { globalThis.fetch = realFetch; });

test('rest doubles per failure and is capped', () => {
  expect(feedRestMs(1)).toBe(FEED_REST_MIN_MS);
  expect(feedRestMs(2)).toBe(2 * FEED_REST_MIN_MS);
  expect(feedRestMs(30)).toBe(FEED_REST_MAX_MS);
});

test('a rate-limited feed is skipped until its rest ends; one success clears it', async () => {
  openDb(':memory:');
  const hits: Record<string, number> = {};
  let limited = true;
  const rss = '<rss><channel><item><title>Bitcoin steady</title><link>https://example.com/a</link><description>x</description></item></channel></rss>';
  globalThis.fetch = (async (url: string) => {
    const id = FEEDS.find((f) => f.url === url)!.id;
    hits[id] = (hits[id] ?? 0) + 1;
    return id === 'coindesk' && limited ? new Response('', { status: 429 }) : new Response(rss, { status: 200 });
  }) as any;
  await ingestNews();
  const first = hits.coindesk;
  expect(first).toBeGreaterThanOrEqual(1);
  expect(feedRest.get('coindesk')?.fails).toBe(1);
  expect(newsStats.feedErrors.coindesk).toContain('resting 10 min');
  await ingestNews();
  expect(hits.coindesk).toBe(first); // resting: not fetched again
  expect(hits.decrypt).toBe(2); // other feeds unaffected
  // rest over and the feed recovers
  feedRest.get('coindesk')!.until = 0;
  limited = false;
  await ingestNews();
  expect(feedRest.has('coindesk')).toBe(false);
  expect(newsStats.feedErrors.coindesk).toBeUndefined();
}, 30_000);
