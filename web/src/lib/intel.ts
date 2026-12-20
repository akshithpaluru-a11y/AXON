// Splits the intelligence feed into headlines and routine readings. The scanner posts a steady stream of notices
// that are true but rarely news (a venue a few bps off the median, a funding reading, a spread). Those fold into one
// digest row per family; everything else (warnings, big moves, volume spikes, range breaks, large prints, news) stays
// a full headline. Pure functions so they can be tested without the UI.
import type { Intel } from './store';

export interface Family { key: string; label: string; test: RegExp; detail: (title: string) => string }

const grab = (re: RegExp) => (t: string) => t.match(re)?.[1] ?? '';

/** Routine scanner families, folded into digest rows when their severity is only 'notice' or 'info'. `detail` is
 *  the one word an expanded row needs besides the coin and the number (which venue, which window). */
export const ROUTINE: Family[] = [
  { key: 'venue', label: 'Venue price gaps', test: /deviates .* from venue median/i, detail: grab(/^\S+ (\S+) deviates/) },
  { key: 'funding', label: 'Perp funding', test: /perp funding/i, detail: () => 'yearly rate' },
  { key: 'spread', label: 'Wide spreads', test: /^\S+ spread .* bps/i, detail: grab(/ on (\S+)/) },
  { key: 'oi', label: 'Open interest', test: /perp OI/i, detail: grab(/ in (\S+)\s*$/) },
];

const QUIET = new Set(['notice', 'info']);

/** The family an item folds into, or null when it is a headline. */
export function familyOf(i: Pick<Intel, 'type' | 'severity' | 'title'>): Family | null {
  if (i.type !== 'scanner' || !QUIET.has(i.severity)) return null;
  return ROUTINE.find((f) => f.test.test(i.title)) ?? null;
}

/** Size of the reading in the title: the first signed number followed by bps or %. */
export function magnitude(title: string): { v: number; unit: 'bps' | '%' } | null {
  const m = title.match(/([+-]?\d+(?:\.\d+)?)\s*(bps|%)/);
  return m ? { v: Number(m[1]), unit: m[2] as 'bps' | '%' } : null;
}

export interface Digest {
  family: Family;
  items: Intel[];                       // newest first, as given
  assets: number;                       // distinct assets
  top: { asset: string; v: number; unit: 'bps' | '%' }[];   // largest reading per asset, biggest first
  from: number; to: number;
}

export function splitFeed(items: Intel[], topN = 3): { headlines: Intel[]; digests: Digest[] } {
  const headlines: Intel[] = [];
  const by = new Map<string, Intel[]>();
  for (const i of items) {
    const f = familyOf(i);
    if (!f) { headlines.push(i); continue; }
    const list = by.get(f.key);
    if (list) list.push(i); else by.set(f.key, [i]);
  }
  const digests: Digest[] = [];
  for (const f of ROUTINE) {
    const list = by.get(f.key);
    if (!list?.length) continue;
    const best = new Map<string, { asset: string; v: number; unit: 'bps' | '%' }>();
    for (const i of list) {
      const m = magnitude(i.title), a = i.assets[0];
      if (!m || !a) continue;
      const cur = best.get(a);
      if (!cur || Math.abs(m.v) > Math.abs(cur.v)) best.set(a, { asset: a, ...m });
    }
    const ts = list.map((i) => i.ts);
    digests.push({
      family: f, items: list, assets: new Set(list.flatMap((i) => i.assets)).size,
      top: [...best.values()].sort((x, y) => Math.abs(y.v) - Math.abs(x.v)).slice(0, topN),
      from: Math.min(...ts), to: Math.max(...ts),
    });
  }
  digests.sort((a, b) => b.items.length - a.items.length);
  return { headlines, digests };
}
