// A feed that keeps failing rests (10 min, doubling to 6 h) instead of being fetched and logged on every poll. One success
// in between does not reset the count; 6 h without a failure, or a few successes in a row, does.
import { afterAll, expect, test } from 'bun:test';
import { openDb } from '../server/core/db';
import { ingestNews, feedRest, feedRestMs, newsStats, FEEDS, FEED_REST_MIN_MS, FEED_REST_MAX_MS, FEED_FORGET_MS, FEED_CLEAR_STREAK } from '../server/agents/news';

const realFetch = globalThis.fetch;
afterAll(() => { globalThis.fetch = realFetch; });

test('rest doubles per failure and is capped', () => {
  expect(feedRestMs(1)).toBe(FEED_REST_MIN_MS);
  expect(feedRestMs(2)).toBe(2 * FEED_REST_MIN_MS);
  expect(feedRestMs(30)).toBe(FEED_REST_MAX_MS);
});

test('a rate-limited feed is skipped until its rest ends; a success in between keeps the count', async () => {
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
  // rest over: one poll gets through, which clears the error but not the count
  feedRest.get('coindesk')!.until = 0;
  limited = false;
  await ingestNews();
  expect(newsStats.feedErrors.coindesk).toBeUndefined();
  expect(feedRest.get('coindesk')?.fails).toBe(1);
  // refused again on the next poll: it rests twice as long, not back to 10 min
  limited = true;
  await ingestNews();
  expect(feedRest.get('coindesk')?.fails).toBe(2);
  expect(newsStats.feedErrors.coindesk).toContain('resting 20 min');
  // 6 h with no failure: a success forgets it
  const r = feedRest.get('coindesk')!;
  r.until = 0;
  r.last -= FEED_FORGET_MS;
  limited = false;
  await ingestNews();
  expect(feedRest.has('coindesk')).toBe(false);
}, 30_000);

test("a stray failure between runs of successes rests 10 min, not longer each time (the Fed's odd 404)", async () => {
  openDb(':memory:');
  feedRest.clear();
  let stray = false;
  const rss = '<rss><channel><item><title>Fed statement</title><link>https://example.com/f</link><description>x</description></item></channel></rss>';
  globalThis.fetch = (async (url: string) => {
    const id = FEEDS.find((f) => f.url === url)!.id;
    return id === 'fed' && stray ? new Response('', { status: 404 }) : new Response(rss, { status: 200 });
  }) as any;
  for (let round = 0; round < 4; round++) {
    stray = true;
    await ingestNews();
    expect(feedRest.get('fed')?.fails).toBe(1); // every stray starts over at the shortest rest
    expect(newsStats.feedErrors.fed).toContain('resting 10 min');
    stray = false;
    for (let k = 0; k < FEED_CLEAR_STREAK; k++) {
      expect(feedRest.has('fed')).toBe(true); // still remembered until the streak completes
      feedRest.get('fed')!.until = 0;
      await ingestNews();
    }
    expect(feedRest.has('fed')).toBe(false);
  }
}, 30_000);

test('one success between refusals is not a streak, so the rest keeps doubling (CoinDesk)', async () => {
  openDb(':memory:');
  feedRest.clear();
  let limited = true;
  const rss = '<rss><channel><item><title>Bitcoin steady</title><link>https://example.com/c</link><description>x</description></item></channel></rss>';
  globalThis.fetch = (async (url: string) => {
    const id = FEEDS.find((f) => f.url === url)!.id;
    return id === 'coindesk' && limited ? new Response('', { status: 429 }) : new Response(rss, { status: 200 });
  }) as any;
  for (let k = 1; k <= 4; k++) {
    limited = true;
    if (feedRest.has('coindesk')) feedRest.get('coindesk')!.until = 0;
    await ingestNews();
    expect(feedRest.get('coindesk')?.fails).toBe(k);
    limited = false;
    feedRest.get('coindesk')!.until = 0;
    await ingestNews();
  }
  expect(newsStats.feedErrors.coindesk).toBeUndefined();
  expect(feedRest.get('coindesk')?.fails).toBe(4);
}, 30_000);
