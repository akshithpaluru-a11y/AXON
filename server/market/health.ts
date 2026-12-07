// Source health tracking: freshness, lag (event time -> receive), reconnects, gaps, outages.
import type { DataHealth, HealthStatus } from '../../shared/types';
import { now, Percentiles, RateCounter } from '../core/util';
import type { Outage } from '../../shared/candles';

export class SourceHealth {
  connected = false;
  disabled: string | null = null;
  blocked: string | null = null;
  lastMessageAt: number | null = null;
  lastError: string | null = null;
  reconnects = 0;
  gaps = 0;
  lag = new Percentiles(2000);
  rate = new RateCounter(10_000);
  outages: Outage[] = [];
  private downSince: number | null = null;
  constructor(public source: string, public staleMs = 15_000, public note?: string) {}

  message(eventTs?: number) {
    const t = now();
    this.lastMessageAt = t;
    this.rate.hit(t);
    if (eventTs && eventTs > 0) this.lag.add(t - eventTs);
  }
  up() {
    this.connected = true;
    this.lastError = null;
    if (this.downSince !== null) { this.outages.push({ from: this.downSince, to: now() }); if (this.outages.length > 200) this.outages.shift(); this.downSince = null; }
  }
  down(err?: string) {
    if (this.connected || this.downSince === null) this.downSince = this.downSince ?? now();
    this.connected = false;
    if (err) this.lastError = err;
  }
  /** Outages including a currently-open one. */
  allOutages(): Outage[] {
    return this.downSince !== null ? [...this.outages, { from: this.downSince, to: Infinity }] : this.outages;
  }
  status(): HealthStatus {
    if (this.blocked) return 'blocked';
    if (this.disabled) return 'disabled';
    if (!this.connected) return this.lastMessageAt ? 'offline' : 'connecting';
    if (!this.lastMessageAt || now() - this.lastMessageAt > this.staleMs) return 'stale';
    return 'live';
  }
  snapshot(): DataHealth {
    return {
      source: this.source,
      status: this.status(),
      lastMessageAt: this.lastMessageAt,
      lastError: this.blocked ?? this.disabled ?? this.lastError,
      reconnects: this.reconnects,
      msgPerSec: Math.round(this.rate.rate() * 10) / 10,
      lagP50: this.lag.p(0.5),
      lagP95: this.lag.p(0.95),
      gaps: this.gaps,
      note: this.note,
    };
  }
}

export const healthRegistry = new Map<string, SourceHealth>();
export function health(source: string, staleMs?: number, note?: string): SourceHealth {
  let h = healthRegistry.get(source);
  if (!h) { h = new SourceHealth(source, staleMs, note); healthRegistry.set(source, h); }
  return h;
}
export const allHealth = () => [...healthRegistry.values()].map((h) => h.snapshot());
