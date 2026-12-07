// Shared, authoritative outputs published by agents. The UI and other agents read the same objects.
import type { Features } from '../analytics/features';
import type { Regime } from '../analytics/regime';

export interface TechView {
  asset: string; asOf: number;
  trend5m: 'up' | 'down' | 'flat'; trend15m: 'up' | 'down' | 'flat'; trend1h: 'up' | 'down' | 'flat';
  aligned: 'up' | 'down' | 'mixed';
  supports: number[]; resistances: number[];
  hypothesis: string; invalidation: string;
}

export const shared = {
  features: new Map<string, Features>(),
  regimes: new Map<string, Regime>(),
  tech: new Map<string, TechView>(),
  correlations: {} as Record<string, Record<string, number>>,
  market: null as null | { asOf: number; breadthUp24h: number; n: number; medianRet24h: number; dispersion: number; btcRv24h: number; avgFundingAnn: number | null; liq15mUsd: number; liqTotalUsd: number; liqSince: number },
  brief: null as null | { asOf: number; text: string; source: 'deterministic' | 'llm'; model?: string },
};
