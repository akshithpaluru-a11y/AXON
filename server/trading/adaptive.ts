// adaptive-v1: each strategy's bet size changes after every closed paper trade.
// A loss shrinks the next bet, a win grows it back. It is a multiplier on the risk policy's normal size, capped at
// 1.0, so it can only ever reduce risk below what the deterministic risk gate already allows, never add any.
// Parameter changes are a separate, evidence-gated step (see review.ts); this is the part that moves every trade.
import { getDb, getSetting, setSetting } from '../core/db';

export const ADAPTIVE_VERSION = 'adaptive-v1';
export const ADAPTIVE_RULES = { onLoss: 0.75, onWin: 1.25, min: 0.25, max: 1 };
const KEY = 'adaptive_size';

type Sizes = Record<string, number>;
const clamp = (m: number) => Math.min(ADAPTIVE_RULES.max, Math.max(ADAPTIVE_RULES.min, m));
const step = (m: number, pnl: number) => clamp(pnl < 0 ? m * ADAPTIVE_RULES.onLoss : m * ADAPTIVE_RULES.onWin);

export const sizeMultipliers = (): Sizes => getSetting<Sizes>(KEY, {});
/** Current bet-size multiplier for a strategy id (no version), 1 if it has no record. */
export function sizeMultiplier(strategyId: string) {
  const m = sizeMultipliers()[strategyId.split('@')[0]];
  return typeof m === 'number' && Number.isFinite(m) ? clamp(m) : 1;
}

/** Apply one closed trade's result. Returns the multiplier before and after. */
export function adaptAfterTrade(strategyId: string, pnl: number) {
  const id = strategyId.split('@')[0];
  const before = sizeMultiplier(id);
  const after = step(before, pnl);
  setSetting(KEY, { ...sizeMultipliers(), [id]: after });
  return { before, after };
}

/** First run: replay every closed paper trade so the sizes reflect history. Does nothing once sizes exist. */
export function seedSizesFromHistory() {
  if (getSetting<Sizes | null>(KEY, null)) return null;
  const rows = getDb().query(`SELECT strategy, realized_pnl FROM positions WHERE status='closed' AND mode='paper' ORDER BY closed_at`).all() as { strategy: string; realized_pnl: number }[];
  const sizes: Sizes = {};
  for (const r of rows) { const id = String(r.strategy).split('@')[0]; sizes[id] = step(sizes[id] ?? 1, r.realized_pnl); }
  setSetting(KEY, sizes);
  return sizes;
}
