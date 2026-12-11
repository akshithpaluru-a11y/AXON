// Operator trades: a paper position the user asks for directly ("long BTC for a week"), not a strategy signal.
// It goes through the same risk gate and paper engine as the bot: market entry, sized by the policy's risk per trade,
// with a stop, a take-profit and a hold time. Recorded under strategy `manual@1`, which no review can retire.
import { loadHistory } from './history';
import { paper } from './paper';
import { bars } from '../analytics/bars';
import { primaryId, ASSET_IDS } from '../core/registry';
import { hub } from '../market/hub';
import { shared } from '../agents/state';
import { now, uid } from '../core/util';
import { mergeCandles } from '../../shared/candles';
import type { Candle } from '../../shared/types';

export const MANUAL_STRATEGY = 'manual@1';
const DAY = 86_400_000;

/** Average true range of UTC daily bars built from hourly candles (the last `n` days). */
export function dailyAtr(hourly: Candle[], n = 14): { atr: number; days: number } | null {
  const days: Candle[] = [];
  for (const b of hourly) {
    const d = Math.floor(b.t / DAY) * DAY;
    const x = days.at(-1);
    if (x && x.t === d) { x.h = Math.max(x.h, b.h); x.l = Math.min(x.l, b.l); x.c = b.c; x.v += b.v; }
    else days.push({ t: d, o: b.o, h: b.h, l: b.l, c: b.c, v: b.v });
  }
  if (days.length < n + 1) return null;
  const tr = days.slice(1).map((d, i) => Math.max(d.h - d.l, Math.abs(d.h - days[i].c), Math.abs(d.l - days[i].c)));
  return { atr: tr.slice(-n).reduce((a, b) => a + b, 0) / n, days: days.length };
}

export interface ManualPlan { stop: number; target: number; stopPct: number; timeStopAt: number }
/** Stop `stopAtr` daily ATRs from the entry (or `stopPct` if given), take-profit `targetR` times that distance. */
export function planManual(o: { side: 'long' | 'short'; ref: number; atr?: number; stopAtr?: number; stopPct?: number; targetR?: number; days: number; t?: number }): ManualPlan {
  const dist = o.stopPct !== undefined ? o.ref * o.stopPct : (o.stopAtr ?? 1.5) * (o.atr ?? NaN);
  if (!(dist > 0 && dist < o.ref)) throw new Error('need a stop: daily history is too short, pass stopPct');
  const r = o.targetR ?? 3, sign = o.side === 'long' ? 1 : -1;
  return { stop: o.ref - sign * dist, target: o.ref + sign * r * dist, stopPct: dist / o.ref, timeStopAt: (o.t ?? now()) + o.days * DAY };
}

/** size: 'max' = the largest position the policy allows (its position cap binds); riskPct = share of equity to risk. */
export async function openManual(req: { asset: string; side?: 'long' | 'short'; days?: number; stopPct?: number; stopAtr?: number; targetR?: number; note?: string; size?: 'max'; riskPct?: number }) {
  const asset = String(req.asset ?? '').toUpperCase();
  if (!ASSET_IDS.includes(asset)) throw new Error(`unknown asset ${asset}`);
  const side = req.side === 'short' ? 'short' : 'long';
  const days = Math.min(30, Math.max(0.05, Number(req.days ?? 7) || 7));
  const instrument = primaryId(asset);
  const book = hub.books.get(instrument);
  const top = side === 'long' ? book?.asks[0] : book?.bids[0]; // a market order pays the ask (long) or hits the bid (short)
  if (!book?.valid || !top) throw new Error(`no valid ${instrument} book to price the entry`);
  const t = now();
  const hourly = mergeCandles(loadHistory(asset, '1h', t - 40 * DAY, t), bars(asset, '1h'));
  const vol = dailyAtr(hourly);
  const plan = planManual({ side, ref: top.p, atr: vol?.atr, stopAtr: req.stopAtr, stopPct: req.stopPct, targetR: req.targetR, days, t });
  const note = String(req.note ?? '').slice(0, 200);
  const r = await paper.submitEntry({
    intent: { clientOrderId: uid('op-'), instrumentId: instrument, asset, side: side === 'long' ? 'buy' : 'sell', purpose: 'entry', refPrice: top.p,
      stop: plan.stop, target: plan.target, strategyId: MANUAL_STRATEGY, createdAt: t, mode: 'paper', orderType: 'market' },
    agent: 'operator', confidence: 0.5, rationale: `operator ${side} for ${days} day(s)${note ? `: ${note}` : ''}`,
    evidence: { dailyAtr: vol?.atr ?? null, stopPct: plan.stopPct, days }, invalidation: `price ${side === 'long' ? '<=' : '>='} ${plan.stop.toPrecision(6)}`,
    timeStopAt: plan.timeStopAt, strategyApproved: true, correlations: shared.correlations[asset] ?? {},
    operator: { riskPct: req.size === 'max' ? paper.policy.maxDailyLossPct : req.riskPct !== undefined ? Number(req.riskPct) : undefined },
  });
  return { approved: r.decision.approved, orderId: r.orderId, qty: r.decision.qty, ref: top.p, ...plan, dailyAtr: vol?.atr ?? null,
    failed: r.decision.checks.filter((c) => !c.pass).map((c) => `${c.name}: ${c.detail}`) };
}
