// Shared data contracts between server, agents and UI.
import type { Timeframe } from './timeframes';

export type VenueId = 'coinbase' | 'kraken' | 'binanceus' | 'krakenfut';
export type InstrumentType = 'spot' | 'perp';
export type Side = 'buy' | 'sell';
export type AggressorSide = Side | 'unknown';

export interface Instrument {
  id: string;              // canonical: `${venue}:${nativeSymbol}`
  venue: VenueId;
  type: InstrumentType;
  asset: string;           // canonical asset id (e.g. BTC)
  base: string;
  quote: string;           // USD / USDT / USDC kept separate, never silently merged
  native: string;          // venue-native symbol
  tick?: number;
  lot?: number;
  linear?: boolean;        // derivatives: linear vs inverse
  contractSize?: number;   // base units per contract
  status: 'active' | 'unavailable';
}

export interface Asset {
  id: string;
  name: string;
  chain: string;           // native chain or host chain
  contract?: string;       // contract address for tokens (identity is chain+contract, never ticker alone)
  coingeckoId: string;
  sector: string;          // taxonomy v1
  venues?: VenueId[];      // venues that list it; default all four (checked against each venue's public product list)
}

export interface Trade {
  instrumentId: string;
  id: string;              // venue trade id
  price: number;
  size: number;            // base units
  side: AggressorSide;     // aggressor side
  sideMethod: 'exchange' | 'unknown';
  ts: number;              // venue event time (ms UTC)
  recv: number;            // local receive time (ms)
  liquidation?: boolean;
}

export interface Candle {
  t: number;               // bucket start ms UTC
  o: number; h: number; l: number; c: number;
  v: number;               // base volume
  q?: number;              // quote notional where known
  n?: number;              // trade count where known
  bv?: number;             // aggressive buy volume where known
  sv?: number;             // aggressive sell volume where known
  uv?: number;             // unknown-side volume
  complete?: boolean;
  gap?: boolean;           // bucket overlaps a known feed outage
}

export interface BookLevel { p: number; s: number }
export interface BookSnapshot {
  instrumentId: string;
  bids: BookLevel[];       // descending
  asks: BookLevel[];       // ascending
  ts: number;
  valid: boolean;
  reason?: string;
}

export type HealthStatus = 'live' | 'connecting' | 'stale' | 'offline' | 'disabled' | 'blocked';
export interface DataHealth {
  source: string;
  status: HealthStatus;
  lastMessageAt: number | null;
  lastError: string | null;
  reconnects: number;
  msgPerSec: number;
  lagP50: number | null;   // venue event time -> local receive, ms
  lagP95: number | null;
  gaps: number;
  note?: string;
}

export interface Ticker {
  instrumentId: string;
  last: number | null;
  bid: number | null;
  ask: number | null;
  open24h: number | null;
  high24h: number | null;
  low24h: number | null;
  vol24h: number | null;   // base units
  ts: number;              // last update ms
  source: string;
}

export interface CandleMeta {
  instrumentId: string;
  venue: VenueId;
  tf: Timeframe;
  source: string;          // human readable source, e.g. "Coinbase Exchange REST candles (1h) aggregated to 4h"
  method: 'native' | 'aggregated' | 'trades';
  coverageFrom: number | null;
  asOf: number;
  stale: boolean;
  notes: string[];
}

/** A structured, evidence-backed observation produced by an agent or analytics module. */
export interface Evidence {
  kind: 'observed' | 'computed' | 'inferred';
  source: string;
  fact: string;
  ref?: string;
  value?: number;
}

export interface IntelItem {
  id: string;
  ts: number;
  type: 'news' | 'large_trade' | 'liquidation' | 'scanner' | 'signal' | 'risk' | 'agent' | 'macro' | 'system' | 'alert';
  severity: 'info' | 'notice' | 'warn' | 'critical';
  title: string;
  body?: string;
  assets: string[];
  source: string;
  url?: string;
  kind: 'observed' | 'computed' | 'inferred';
  meta?: Record<string, unknown>;
}

export type Mode = 'backtest' | 'paper' | 'live';
