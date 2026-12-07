// Aggregate market metadata: CoinGecko (global market cap, dominance, volume, per-asset market cap/supply)
// and alternative.me Crypto Fear & Greed index. Both are third-party aggregates, labelled as such in the UI.
import { fetchJson, log, now } from '../core/util';
import { ASSETS } from '../core/registry';
import { health } from '../market/health';

export interface GlobalMetrics {
  totalMcapUsd: number; totalVolUsd: number; btcDominance: number; ethDominance: number; mcapChange24h: number; ts: number; source: string;
}
export interface AssetMeta {
  asset: string; mcap: number | null; fdv: number | null; circulating: number | null; total: number | null; max: number | null;
  rank: number | null; vol24h: number | null; change1h: number | null; change7d: number | null; ts: number;
}
export interface Sentiment { value: number; label: string; ts: number; source: string }

const hg = health('coingecko', 10 * 60_000, 'CoinGecko public API (global + markets), polled every 3 min');
const hf = health('feargreed', 26 * 3600_000, 'alternative.me Crypto Fear & Greed (daily)');
export const macro = { global: null as GlobalMetrics | null, assets: new Map<string, AssetMeta>(), sentiment: null as Sentiment | null };
const timers: ReturnType<typeof setInterval>[] = [];

async function pollGecko() {
  try {
    const g = await fetchJson<any>('https://api.coingecko.com/api/v3/global');
    const d = g.data;
    macro.global = {
      totalMcapUsd: d.total_market_cap.usd, totalVolUsd: d.total_volume.usd, btcDominance: d.market_cap_percentage.btc,
      ethDominance: d.market_cap_percentage.eth, mcapChange24h: d.market_cap_change_percentage_24h_usd, ts: d.updated_at * 1000, source: 'CoinGecko /global',
    };
    const ids = ASSETS.map((a) => a.coingeckoId).join(',');
    const rows = await fetchJson<any[]>(`https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&ids=${ids}&price_change_percentage=1h,7d`);
    for (const r of rows) {
      const a = ASSETS.find((x) => x.coingeckoId === r.id);
      if (!a) continue;
      macro.assets.set(a.id, {
        asset: a.id, mcap: r.market_cap, fdv: r.fully_diluted_valuation, circulating: r.circulating_supply, total: r.total_supply, max: r.max_supply,
        rank: r.market_cap_rank, vol24h: r.total_volume, change1h: r.price_change_percentage_1h_in_currency ?? null, change7d: r.price_change_percentage_7d_in_currency ?? null,
        ts: Date.parse(r.last_updated),
      });
    }
    hg.up(); hg.message();
  } catch (e) {
    hg.down((e as Error).message);
    log('warn', 'coingecko', (e as Error).message);
  }
}

async function pollFng() {
  try {
    const r = await fetchJson<any>('https://api.alternative.me/fng/?limit=1');
    const x = r.data[0];
    macro.sentiment = { value: +x.value, label: x.value_classification, ts: +x.timestamp * 1000, source: 'alternative.me Fear & Greed' };
    hf.up(); hf.message(); // daily index: event-time lag is not meaningful
  } catch (e) {
    hf.down((e as Error).message);
  }
}

export async function startMacro() {
  await Promise.allSettled([pollGecko(), pollFng()]);
  timers.push(setInterval(pollGecko, 3 * 60_000), setInterval(pollFng, 30 * 60_000));
}
export function stopMacro() { timers.forEach(clearInterval); }
export const macroAge = () => (macro.global ? now() - macro.global.ts : null);
