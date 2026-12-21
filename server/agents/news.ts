// News ingestion: public RSS feeds -> sanitized, deduplicated, clustered, asset-tagged, rule-classified items.
// All external text is UNTRUSTED DATA: it is stripped to plain text, length-capped, never executed, never
// passed to tools, and cannot alter policy or trigger orders. Only headline + short excerpt + link are kept.
import { fetchJson, log, now, sha } from '../core/util';
import { getDb, j } from '../core/db';
import { ASSET_ALIASES } from '../core/registry';
import { health } from '../market/health';

export interface Feed { id: string; url: string; publisher: string; credibility: number; kind: 'crypto' | 'macro' }
// Credibility is a transparent static prior by publisher type (editorial outlet vs primary source), not a model output.
export const FEEDS: Feed[] = [
  { id: 'coindesk', url: 'https://www.coindesk.com/arc/outboundfeeds/rss/', publisher: 'CoinDesk', credibility: 0.75, kind: 'crypto' },
  { id: 'cointelegraph', url: 'https://cointelegraph.com/rss', publisher: 'Cointelegraph', credibility: 0.65, kind: 'crypto' },
  { id: 'decrypt', url: 'https://decrypt.co/feed', publisher: 'Decrypt', credibility: 0.65, kind: 'crypto' },
  { id: 'theblock', url: 'https://www.theblock.co/rss.xml', publisher: 'The Block', credibility: 0.75, kind: 'crypto' },
  { id: 'fed', url: 'https://www.federalreserve.gov/feeds/press_all.xml', publisher: 'Federal Reserve (primary source)', credibility: 0.95, kind: 'macro' },
];

export interface NewsItem {
  id: string; url: string; source: string; title: string; summary: string; published_at: number; ingested_at: number;
  assets: string[]; event_type: string; verification: 'primary_source' | 'reported' | 'unverified'; credibility: number;
  sentiment: number; impact: 'high' | 'medium' | 'low'; cluster_id: string;
}

const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&apos;': "'", '&nbsp;': ' ' };
export function sanitize(s: string, max = 400): string {
  return s
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, '$1')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ').replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&#(\d+);/g, (_, d) => String.fromCharCode(+d))
    .replace(/&[a-z#0-9]+;/gi, (m) => ENTITIES[m] ?? ' ')
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, max);
}

export function parseRss(xml: string): { title: string; link: string; pub: number; desc: string }[] {
  const items: { title: string; link: string; pub: number; desc: string }[] = [];
  for (const m of xml.matchAll(/<item\b[\s\S]*?<\/item>/g)) {
    const block = m[0];
    const tag = (t: string) => block.match(new RegExp(`<${t}\\b[^>]*>([\\s\\S]*?)</${t}>`))?.[1] ?? '';
    const title = sanitize(tag('title'), 300);
    const link = sanitize(tag('link'), 500);
    const pubRaw = sanitize(tag('pubDate') || tag('dc:date'), 80);
    const pub = Date.parse(pubRaw);
    if (!title || !/^https?:\/\//.test(link)) continue;
    items.push({ title, link, pub: Number.isFinite(pub) ? pub : NaN, desc: sanitize(tag('description'), 280) });
  }
  return items;
}

/** Entity resolution: strong aliases match directly; weak/ambiguous tickers need a cashtag or crypto context. */
export function tagAssets(text: string): string[] {
  const t = ` ${text.toLowerCase()} `;
  const ctx = /\b(crypto|token|coin|blockchain|defi|exchange|etf|staking|network|price)\b/.test(t);
  const out: string[] = [];
  for (const [asset, a] of Object.entries(ASSET_ALIASES)) {
    const strong = a.strong.some((w) => new RegExp(`\\b${w.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(t));
    const cashtag = new RegExp(`\\$${asset.toLowerCase()}\\b`).test(t);
    // Ambiguous tickers (SOL, LINK, NEAR, DOT...) count only as an UPPERCASE ticker inside crypto context.
    const ticker = ctx && new RegExp(`\\b${asset}\\b`).test(text);
    if (strong || cashtag || ticker) out.push(asset);
  }
  return out;
}

const RULES: [string, RegExp, 'high' | 'medium' | 'low'][] = [
  ['security_incident', /\b(hack|hacked|exploit|exploited|drain(ed)?|breach|stolen|attack(er)?)\b/i, 'high'],
  ['regulation', /\b(sec|cftc|regulat\w*|lawsuit|court|ban|sanction\w*|enforcement|bill|legislation)\b/i, 'medium'],
  ['etf_flows', /\b(etf|inflows?|outflows?)\b/i, 'medium'],
  ['macro', /\b(fed|fomc|rate (cut|hike)|inflation|cpi|treasury|jobs report|monetary policy)\b/i, 'medium'],
  ['exchange', /\b(listing|delist\w*|exchange outage|halts? (deposits|withdrawals)|binance|coinbase|kraken)\b/i, 'medium'],
  ['liquidations', /\b(liquidat\w*)\b/i, 'medium'],
  ['protocol', /\b(upgrade|hard fork|mainnet|testnet|governance|proposal)\b/i, 'low'],
  ['markets', /\b(price|rally|surge|plunge|drop|slump|record high|all-time high)\b/i, 'low'],
];
const POS = /\b(surge|rall(y|ies)|gain|record|approve[sd]?|inflows?|bull\w*|soar\w*|jump\w*|rebound\w*|upgrade)\b/gi;
const NEG = /\b(plunge\w*|drop\w*|slump\w*|hack\w*|exploit\w*|lawsuit|ban\w*|outflows?|bear\w*|crash\w*|fall\w*|liquidat\w*|fear)\b/gi;
const RUMOR = /\b(rumou?r|reportedly|unconfirmed|could|may|might|speculat\w*|sources say)\b/i;

export function classify(title: string, desc: string, feed: Feed) {
  const text = `${title}. ${desc}`;
  let event_type = 'general', impact: 'high' | 'medium' | 'low' = 'low';
  for (const [t, re, imp] of RULES) if (re.test(text)) { event_type = t; impact = imp; break; }
  const pos = (text.match(POS) ?? []).length, neg = (text.match(NEG) ?? []).length;
  const sentiment = pos + neg ? (pos - neg) / (pos + neg) : 0;
  const verification = feed.kind === 'macro' ? 'primary_source' : RUMOR.test(title) ? 'unverified' : 'reported';
  return { event_type, impact, sentiment, verification } as const;
}

/** Near-duplicate fingerprint: normalized significant title tokens. */
export function fingerprint(title: string) {
  const stop = new Set(['the', 'a', 'an', 'to', 'of', 'in', 'on', 'for', 'and', 'as', 'is', 'at', 'by', 'with', 'from', 'after', 'its', 'this', 'that']);
  return title.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter((w) => w.length > 2 && !stop.has(w)).sort();
}
const jaccard = (a: string[], b: string[]) => { const A = new Set(a), B = new Set(b); let i = 0; for (const x of A) if (B.has(x)) i++; return i / (A.size + B.size - i || 1); };

const h = health('news', 20 * 60_000, 'RSS: CoinDesk, Cointelegraph, Decrypt, The Block, Federal Reserve');
const recent: { id: string; fp: string[]; cluster: string; ts: number }[] = [];
export const newsStats = { fetched: 0, inserted: 0, duplicates: 0, clustered: 0, feedErrors: {} as Record<string, string> };

/** A feed that keeps failing (CoinDesk answers almost every poll with HTTP 429) rests for 10 min, doubling per failure up
 *  to 6 h, instead of being hit, and logged, on every poll. One success doesn't forget the count: CoinDesk lets one poll
 *  through after each rest and refuses the next, and clearing on that one success kept it at 10 min (908 refusals in the
 *  log by Dec 17). The count is forgotten after 6 h with no failure, or after FEED_CLEAR_STREAK successes in a row: the
 *  Fed's site answers a stray 404 every few hours between normal polls, and without the streak those strays added up to
 *  rests of 160 and 320 min (Dec 18 and 19), so the primary macro source sat out for hours at a time. */
export const FEED_REST_MIN_MS = 10 * 60_000, FEED_REST_MAX_MS = 6 * 3_600_000, FEED_FORGET_MS = 6 * 3_600_000, FEED_CLEAR_STREAK = 3;
export const feedRest = new Map<string, { fails: number; until: number; last: number; ok?: number }>();
export function feedRestMs(fails: number) { return Math.min(FEED_REST_MAX_MS, FEED_REST_MIN_MS * 2 ** Math.max(0, fails - 1)); }

export async function ingestNews(): Promise<NewsItem[]> {
  const db = getDb();
  const fresh: NewsItem[] = [];
  let anyOk = false;
  if (!recent.length) {
    for (const r of db.query('SELECT id, title, cluster_id, published_at FROM news ORDER BY published_at DESC LIMIT 300').all() as any[]) recent.push({ id: r.id, fp: fingerprint(r.title), cluster: r.cluster_id, ts: r.published_at });
  }
  let tried = 0;
  for (const feed of FEEDS) {
    if ((feedRest.get(feed.id)?.until ?? 0) > now()) continue;
    tried++;
    try {
      const xml = await fetchJson<string>(feed.url, { text: true, timeoutMs: 10_000, retries: 1 });
      anyOk = true;
      delete newsStats.feedErrors[feed.id];
      const r = feedRest.get(feed.id);
      if (r && now() - r.last < FEED_FORGET_MS && (r.ok ?? 0) + 1 < FEED_CLEAR_STREAK) { r.until = 0; r.ok = (r.ok ?? 0) + 1; } else feedRest.delete(feed.id);
      for (const it of parseRss(xml).slice(0, 40)) {
        newsStats.fetched++;
        const id = sha(it.link).slice(0, 24);
        const contentHash = sha(it.title + it.desc).slice(0, 16);
        const existing = db.query('SELECT content_hash, revision FROM news WHERE id=?').get(id) as any;
        if (existing) {
          if (existing.content_hash !== contentHash) {
            // revision: keep history in memory store, update the row
            db.query('UPDATE news SET title=?, summary=?, content_hash=?, revision=revision+1 WHERE id=?').run(it.title, it.desc, contentHash, id);
          } else newsStats.duplicates++;
          continue;
        }
        const fp = fingerprint(it.title);
        const match = recent.find((r) => jaccard(r.fp, fp) >= 0.6);
        const cluster = match ? match.cluster : id;
        if (match) newsStats.clustered++;
        const cls = classify(it.title, it.desc, feed);
        const item: NewsItem = {
          id, url: it.link, source: feed.publisher, title: it.title, summary: it.desc, published_at: Number.isFinite(it.pub) ? it.pub : now(), ingested_at: now(),
          assets: feed.kind === 'macro' ? [] : tagAssets(`${it.title} ${it.desc}`), event_type: feed.kind === 'macro' ? 'macro' : cls.event_type,
          verification: cls.verification, credibility: feed.credibility, sentiment: cls.sentiment, impact: feed.kind === 'macro' ? 'medium' : cls.impact, cluster_id: cluster,
        };
        db.query(`INSERT INTO news (id, url, source, title, summary, published_at, ingested_at, assets, event_type, verification, credibility, sentiment, impact, cluster_id, content_hash)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(item.id, item.url, item.source, item.title, item.summary, item.published_at, item.ingested_at, j(item.assets), item.event_type,
          item.verification, item.credibility, item.sentiment, item.impact, item.cluster_id, contentHash);
        recent.unshift({ id, fp, cluster, ts: item.published_at });
        if (recent.length > 500) recent.pop();
        newsStats.inserted++;
        fresh.push(item);
      }
    } catch (e) {
      const prev = feedRest.get(feed.id);
      const fails = (prev && now() - prev.last < FEED_FORGET_MS ? prev.fails : 0) + 1, rest = feedRestMs(fails);
      feedRest.set(feed.id, { fails, until: now() + rest, last: now(), ok: 0 });
      newsStats.feedErrors[feed.id] = `${(e as Error).message} (resting ${Math.round(rest / 60_000)} min)`;
      log('warn', 'news', `${feed.id}: ${(e as Error).message}; resting ${Math.round(rest / 60_000)} min`);
    }
  }
  if (anyOk) { h.up(); h.message(); } else if (tried) h.down('all feeds failed');
  return fresh;
}

export function recentNews(limit = 100, asset?: string): NewsItem[] {
  const rows = getDb().query(`SELECT * FROM news ${asset ? "WHERE assets LIKE ?" : ''} ORDER BY published_at DESC LIMIT ?`).all(...([...(asset ? [`%"${asset}"%`] : []), limit] as any[])) as any[];
  return rows.map((r) => ({ ...r, assets: JSON.parse(r.assets ?? '[]') }));
}
