// Canonical asset + instrument registry. Asset identity = chain + contract where applicable, never ticker alone.
// Venue instruments keep their native symbol and quote currency (USD vs USDT vs USDC are never merged).
import type { Asset, Instrument, VenueId } from '../../shared/types';

export const TAXONOMY_VERSION = 'sectors-v1';

export const ASSETS: Asset[] = [
  { id: 'BTC', name: 'Bitcoin', chain: 'bitcoin', coingeckoId: 'bitcoin', sector: 'Store of Value' },
  { id: 'ETH', name: 'Ethereum', chain: 'ethereum', coingeckoId: 'ethereum', sector: 'Smart Contract L1' },
  { id: 'SOL', name: 'Solana', chain: 'solana', coingeckoId: 'solana', sector: 'Smart Contract L1' },
  { id: 'XRP', name: 'XRP', chain: 'xrpl', coingeckoId: 'ripple', sector: 'Payments' },
  { id: 'DOGE', name: 'Dogecoin', chain: 'dogecoin', coingeckoId: 'dogecoin', sector: 'Meme' },
  { id: 'ADA', name: 'Cardano', chain: 'cardano', coingeckoId: 'cardano', sector: 'Smart Contract L1' },
  { id: 'AVAX', name: 'Avalanche', chain: 'avalanche', coingeckoId: 'avalanche-2', sector: 'Smart Contract L1' },
  { id: 'LINK', name: 'Chainlink', chain: 'ethereum', contract: '0x514910771af9ca656af840dff83e8264ecf986ca', coingeckoId: 'chainlink', sector: 'Oracle / Infra' },
  { id: 'LTC', name: 'Litecoin', chain: 'litecoin', coingeckoId: 'litecoin', sector: 'Payments' },
  { id: 'DOT', name: 'Polkadot', chain: 'polkadot', coingeckoId: 'polkadot', sector: 'Interop / Infra' },
  { id: 'BCH', name: 'Bitcoin Cash', chain: 'bitcoin-cash', coingeckoId: 'bitcoin-cash', sector: 'Payments' },
  { id: 'UNI', name: 'Uniswap', chain: 'ethereum', contract: '0x1f9840a85d5af5bf1d1762f925bdaddc4201f984', coingeckoId: 'uniswap', sector: 'DeFi' },
  { id: 'AAVE', name: 'Aave', chain: 'ethereum', contract: '0x7fc66500c84a76ad7e9c93437bfc5ac33e2ddae9', coingeckoId: 'aave', sector: 'DeFi' },
  { id: 'XLM', name: 'Stellar', chain: 'stellar', coingeckoId: 'stellar', sector: 'Payments' },
  { id: 'ATOM', name: 'Cosmos Hub', chain: 'cosmoshub', coingeckoId: 'cosmos', sector: 'Interop / Infra' },
  { id: 'NEAR', name: 'NEAR Protocol', chain: 'near', coingeckoId: 'near', sector: 'Smart Contract L1' },
];
export const ASSET_IDS = ASSETS.map((a) => a.id);
export const assetById = new Map(ASSETS.map((a) => [a.id, a]));

// Kraken spot WS v2 uses BTC/DOGE; REST AssetPairs `wsname` uses XBT/XDG.
const KRAKEN_V1: Record<string, string> = { BTC: 'XBT', DOGE: 'XDG' };
const KF_BASE: Record<string, string> = { BTC: 'XBT' };

function build(): Instrument[] {
  const out: Instrument[] = [];
  for (const a of ASSETS) {
    out.push({ id: `coinbase:${a.id}-USD`, venue: 'coinbase', type: 'spot', asset: a.id, base: a.id, quote: 'USD', native: `${a.id}-USD`, status: 'active' });
    out.push({ id: `kraken:${a.id}/USD`, venue: 'kraken', type: 'spot', asset: a.id, base: a.id, quote: 'USD', native: `${a.id}/USD`, status: 'active' });
    out.push({ id: `binanceus:${a.id}USD`, venue: 'binanceus', type: 'spot', asset: a.id, base: a.id, quote: 'USD', native: `${a.id}USD`, status: 'active' });
    out.push({ id: `krakenfut:PF_${KF_BASE[a.id] ?? a.id}USD`, venue: 'krakenfut', type: 'perp', asset: a.id, base: a.id, quote: 'USD', native: `PF_${KF_BASE[a.id] ?? a.id}USD`, linear: true, contractSize: 1, status: 'active' });
  }
  return out;
}

export const INSTRUMENTS: Instrument[] = build();
export const instrumentById = new Map(INSTRUMENTS.map((i) => [i.id, i]));
export const krakenV1Name = (asset: string) => `${KRAKEN_V1[asset] ?? asset}/USD`;

export function instrumentsFor(venue: VenueId) { return INSTRUMENTS.filter((i) => i.venue === venue); }
export function spotFor(asset: string, venue: VenueId = 'coinbase') { return instrumentById.get(venue === 'coinbase' ? `coinbase:${asset}-USD` : venue === 'kraken' ? `kraken:${asset}/USD` : `binanceus:${asset}USD`); }
export function perpFor(asset: string) { return INSTRUMENTS.find((i) => i.venue === 'krakenfut' && i.asset === asset); }

/** Primary execution/reference venue for paper trading. */
export const PRIMARY_VENUE: VenueId = 'coinbase';
export const primaryId = (asset: string) => `coinbase:${asset}-USD`;

export const VENUE_LABEL: Record<VenueId, string> = {
  coinbase: 'Coinbase Exchange',
  kraken: 'Kraken Spot',
  binanceus: 'Binance.US',
  krakenfut: 'Kraken Futures',
};

/** Alias dictionary for news entity resolution. Ambiguous short tickers require context words. */
export const ASSET_ALIASES: Record<string, { strong: string[]; weak?: string[] }> = {
  BTC: { strong: ['bitcoin', 'btc', 'satoshi'] },
  ETH: { strong: ['ethereum', 'ether ', 'eth '] },
  SOL: { strong: ['solana'], weak: ['sol '] },
  XRP: { strong: ['xrp', 'ripple'] },
  DOGE: { strong: ['dogecoin', 'doge'] },
  ADA: { strong: ['cardano'], weak: ['ada '] },
  AVAX: { strong: ['avalanche', 'avax'] },
  LINK: { strong: ['chainlink'], weak: ['link '] },
  LTC: { strong: ['litecoin', 'ltc'] },
  DOT: { strong: ['polkadot'], weak: ['dot '] },
  BCH: { strong: ['bitcoin cash', 'bch'] },
  UNI: { strong: ['uniswap'], weak: ['uni '] },
  AAVE: { strong: ['aave'] },
  XLM: { strong: ['stellar', 'xlm'] },
  ATOM: { strong: ['cosmos hub', 'atom token'], weak: ['atom'] },
  NEAR: { strong: ['near protocol'], weak: ['near '] },
};
