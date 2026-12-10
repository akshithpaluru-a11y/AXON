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
  // Added Dec 9 2026 by one rule: listed on Coinbase, Kraken spot and Kraken futures, at least $1M a day on Coinbase,
  // and at least a year of Coinbase history. `venues` is checked against each venue's public product list.
  { id: 'ZEC', name: 'Zcash', chain: 'zcash', coingeckoId: 'zcash', sector: 'Privacy' },
  { id: 'TAO', name: 'Bittensor', chain: 'bittensor', coingeckoId: 'bittensor', sector: 'AI', venues: ['kraken', 'krakenfut'] },
  { id: 'SUI', name: 'Sui', chain: 'sui', coingeckoId: 'sui', sector: 'Smart Contract L1' },
  { id: 'STRK', name: 'Starknet', chain: 'starknet', coingeckoId: 'starknet', sector: 'Layer 2', venues: ['kraken', 'krakenfut'] },
  { id: 'ALGO', name: 'Algorand', chain: 'algorand', coingeckoId: 'algorand', sector: 'Smart Contract L1' },
  { id: 'HBAR', name: 'Hedera', chain: 'hedera', coingeckoId: 'hedera-hashgraph', sector: 'Smart Contract L1' },
  { id: 'ENA', name: 'Ethena', chain: 'ethereum', contract: '0x57e114b691db790c35207b2e685d4a43181e6061', coingeckoId: 'ethena', sector: 'DeFi', venues: ['kraken', 'krakenfut'] },
  { id: 'ONDO', name: 'Ondo', chain: 'ethereum', contract: '0xfaba6f8e4a5e8ab82f62fe7c39859fa577269be3', coingeckoId: 'ondo-finance', sector: 'DeFi', venues: ['kraken', 'krakenfut'] },
  { id: 'PEPE', name: 'Pepe', chain: 'ethereum', contract: '0x6982508145454ce325ddbe47a25d4ec3d2311933', coingeckoId: 'pepe', sector: 'Meme' },
  { id: 'FET', name: 'Fetch.ai', chain: 'ethereum', contract: '0xaea46a60368a7bd060eec7df8cba43b7ef41ad85', coingeckoId: 'fetch-ai', sector: 'AI' },
  { id: 'QNT', name: 'Quant', chain: 'ethereum', contract: '0x4a220e6096b25eadb88358cb44068a3248254675', coingeckoId: 'quant-network', sector: 'Interop / Infra', venues: ['kraken', 'krakenfut'] },
  { id: 'PUMP', name: 'Pump.fun', chain: 'solana', coingeckoId: 'pump-fun', sector: 'Meme', venues: ['kraken', 'krakenfut'] },
  { id: 'BNB', name: 'BNB', chain: 'bnb', coingeckoId: 'binancecoin', sector: 'Exchange' },
  { id: 'MON', name: 'Monad', chain: 'monad', coingeckoId: 'monad', sector: 'Smart Contract L1', venues: ['kraken', 'krakenfut'] },
  { id: 'WLFI', name: 'World Liberty Financial', chain: 'ethereum', coingeckoId: 'world-liberty-financial', sector: 'DeFi', venues: ['kraken', 'krakenfut'] },
  { id: 'FARTCOIN', name: 'Fartcoin', chain: 'solana', coingeckoId: 'fartcoin', sector: 'Meme', venues: ['kraken', 'krakenfut'] },
  { id: 'APE', name: 'ApeCoin', chain: 'ethereum', contract: '0x4d224452801aced8b2f0aebe155379bb5d594381', coingeckoId: 'apecoin', sector: 'Meme', venues: ['kraken', 'krakenfut'] },
  { id: 'INJ', name: 'Injective', chain: 'injective', coingeckoId: 'injective-protocol', sector: 'DeFi', venues: ['kraken', 'krakenfut'] },
  { id: 'ICP', name: 'Internet Computer', chain: 'icp', coingeckoId: 'internet-computer', sector: 'Smart Contract L1' },
  { id: 'ZRO', name: 'LayerZero', chain: 'ethereum', contract: '0x6985884c4392d348587b19cb9eaaf157f13271cd', coingeckoId: 'layerzero', sector: 'Interop / Infra', venues: ['kraken', 'krakenfut'] },
  { id: 'RENDER', name: 'Render', chain: 'solana', coingeckoId: 'render-token', sector: 'AI' },
  { id: 'CRV', name: 'Curve DAO', chain: 'ethereum', contract: '0xd533a949740bb3306d119cc777fa900ba034cd52', coingeckoId: 'curve-dao-token', sector: 'DeFi' },
  { id: 'TRUMP', name: 'Official Trump', chain: 'solana', coingeckoId: 'official-trump', sector: 'Meme' },
  { id: 'SYRUP', name: 'Maple Finance', chain: 'ethereum', contract: '0x643c4e15d7d62ad0abec4a9bd4b001aa3ef52d66', coingeckoId: 'syrup', sector: 'DeFi', venues: ['kraken', 'krakenfut'] },
];
export const ASSET_IDS = ASSETS.map((a) => a.id);
export const assetById = new Map(ASSETS.map((a) => [a.id, a]));

// Kraken spot WS v2 uses BTC/DOGE; REST AssetPairs `wsname` uses XBT/XDG.
const KRAKEN_V1: Record<string, string> = { BTC: 'XBT', DOGE: 'XDG' };
const KF_BASE: Record<string, string> = { BTC: 'XBT' };

/** Whether a venue lists the coin (every coin is on Coinbase, the paper-trading venue). */
export const onVenue = (a: Asset, v: VenueId) => v === 'coinbase' || !a.venues || a.venues.includes(v);

function build(): Instrument[] {
  const out: Instrument[] = [];
  for (const a of ASSETS) {
    out.push({ id: `coinbase:${a.id}-USD`, venue: 'coinbase', type: 'spot', asset: a.id, base: a.id, quote: 'USD', native: `${a.id}-USD`, status: 'active' });
    if (onVenue(a, 'kraken')) out.push({ id: `kraken:${a.id}/USD`, venue: 'kraken', type: 'spot', asset: a.id, base: a.id, quote: 'USD', native: `${a.id}/USD`, status: 'active' });
    if (onVenue(a, 'binanceus')) out.push({ id: `binanceus:${a.id}USD`, venue: 'binanceus', type: 'spot', asset: a.id, base: a.id, quote: 'USD', native: `${a.id}USD`, status: 'active' });
    if (onVenue(a, 'krakenfut')) out.push({ id: `krakenfut:PF_${KF_BASE[a.id] ?? a.id}USD`, venue: 'krakenfut', type: 'perp', asset: a.id, base: a.id, quote: 'USD', native: `PF_${KF_BASE[a.id] ?? a.id}USD`, linear: true, contractSize: 1, status: 'active' });
  }
  return out;
}

export const INSTRUMENTS: Instrument[] = build();
export const instrumentById = new Map(INSTRUMENTS.map((i) => [i.id, i]));
export const krakenV1Name = (asset: string) => `${KRAKEN_V1[asset] ?? asset}/USD`;

export function instrumentsFor(venue: VenueId) { return INSTRUMENTS.filter((i) => i.venue === venue); }
/** The coin's USD spot instrument on a venue; undefined when that venue does not list it. */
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
  ZEC: { strong: ['zcash', 'zec'] },
  TAO: { strong: ['bittensor'], weak: ['tao '] },
  SUI: { strong: ['sui network', 'sui blockchain'], weak: ['sui '] },
  STRK: { strong: ['starknet', 'strk'] },
  ALGO: { strong: ['algorand'], weak: ['algo '] },
  HBAR: { strong: ['hedera', 'hbar'] },
  ENA: { strong: ['ethena'], weak: ['ena '] },
  ONDO: { strong: ['ondo finance', 'ondo '] },
  PEPE: { strong: ['pepe coin', 'pepecoin', '$pepe'], weak: ['pepe'] },
  FET: { strong: ['fetch.ai', 'fetch ai'], weak: ['fet '] },
  QNT: { strong: ['quant network', 'qnt'] },
  PUMP: { strong: ['pump.fun', 'pumpfun'], weak: ['pump token'] },
  BNB: { strong: ['bnb', 'binance coin'] },
  MON: { strong: ['monad'], weak: ['mon token'] },
  WLFI: { strong: ['world liberty financial', 'wlfi'] },
  FARTCOIN: { strong: ['fartcoin'] },
  APE: { strong: ['apecoin'], weak: ['ape '] },
  INJ: { strong: ['injective'], weak: ['inj '] },
  ICP: { strong: ['internet computer', 'dfinity'], weak: ['icp '] },
  ZRO: { strong: ['layerzero'], weak: ['zro '] },
  RENDER: { strong: ['render network', 'render token'], weak: ['render '] },
  CRV: { strong: ['curve finance', 'curve dao'], weak: ['crv '] },
  TRUMP: { strong: ['$trump', 'trump memecoin', 'trump meme coin', 'official trump'] },
  SYRUP: { strong: ['maple finance', 'syrup token'], weak: ['syrup'] },
};
