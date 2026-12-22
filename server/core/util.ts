// Small runtime utilities: logging, event bus, rate-limited fetch, backoff, metrics.

export const now = () => Date.now();

/** The public read-only demo (AXON_DEMO=1): anyone may look, nobody may change anything (api/http.ts), and it places no
 *  trades, not even paper ones: signals are scored and shown, then stop short of an order (agents/trading-agents.ts). */
export const isDemo = (env: Record<string, string | undefined> = process.env) => env.AXON_DEMO === '1';
/** Timers hold at most 2^31−1 ms. A longer one fires after 1 ms and Bun prints a warning each time, so a caller looping
 *  on a huge wait spins and floods the log (Dec 11: 8.5 million warnings, 3.3 GB, after the system clock jumped). */
export const MAX_TIMER_MS = 2_147_483_647;
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, Math.min(MAX_TIMER_MS, Math.max(0, ms || 0))));
export const uid = (p = '') => p + crypto.randomUUID().replace(/-/g, '').slice(0, 16);
export const round = (x: number, d = 8) => Math.round(x * 10 ** d) / 10 ** d;

export function sha(s: string): string {
  return new Bun.CryptoHasher('sha256').update(s).digest('hex');
}

type Level = 'debug' | 'info' | 'warn' | 'error';
export interface LogLine { ts: number; level: Level; scope: string; msg: string }
const LOG_RING: LogLine[] = [];
const logListeners = new Set<(l: LogLine) => void>();
export function log(level: Level, scope: string, msg: string) {
  const line = { ts: now(), level, scope, msg };
  LOG_RING.push(line);
  if (LOG_RING.length > 2000) LOG_RING.shift();
  if (level !== 'debug' || process.env.AXON_DEBUG) console.log(`${new Date(line.ts).toISOString()} ${level.toUpperCase().padEnd(5)} [${scope}] ${msg}`);
  for (const f of logListeners) f(line);
}
export const recentLogs = (n = 300) => LOG_RING.slice(-n);
export const onLog = (f: (l: LogLine) => void) => (logListeners.add(f), () => logListeners.delete(f));

/** Minimal typed pub/sub. */
export class Bus<E extends Record<string, unknown>> {
  private m = new Map<keyof E, Set<(x: any) => void>>();
  on<K extends keyof E>(k: K, f: (x: E[K]) => void) {
    if (!this.m.has(k)) this.m.set(k, new Set());
    this.m.get(k)!.add(f);
    return () => this.m.get(k)!.delete(f);
  }
  emit<K extends keyof E>(k: K, x: E[K]) {
    const s = this.m.get(k);
    if (!s) return;
    for (const f of s) {
      try { f(x); } catch (e) { log('error', 'bus', `${String(k)} handler: ${(e as Error).message}`); }
    }
  }
}

/** Jittered exponential backoff. */
export function backoff(attempt: number, base = 1000, max = 30_000) {
  const exp = Math.min(max, base * 2 ** attempt);
  return Math.round(exp / 2 + Math.random() * (exp / 2));
}

/** Per-host token bucket so REST backfills respect provider rate limits. */
/** Refills on the monotonic clock. On the wall clock, the system clock jumping back 122 days (Dec 11, 02:03 UTC) left
 *  every bucket 122 days in debt: each request waited "forever", and the overflowing timer turned that into a spin. */
export class TokenBucket {
  private tokens: number;
  private last = performance.now();
  constructor(private rate: number, private burst: number) { this.tokens = burst; }
  async take() {
    for (;;) {
      const t = performance.now();
      this.tokens = Math.min(this.burst, this.tokens + (Math.max(0, t - this.last) / 1000) * this.rate);
      this.last = t;
      if (this.tokens >= 1) { this.tokens -= 1; return; }
      await sleep(Math.ceil(((1 - this.tokens) / this.rate) * 1000));
    }
  }
}
const LIMITS: Record<string, [number, number]> = {
  'api.exchange.coinbase.com': [6, 6],     // public limit is ~10 req/s; stay well under
  'api.kraken.com': [0.8, 3],
  'futures.kraken.com': [2, 4],
  'api.binance.us': [5, 10],
  'api.coingecko.com': [0.2, 2],           // free tier: be conservative
};
const buckets = new Map<string, TokenBucket>();

export class HttpError extends Error {
  constructor(public status: number, msg: string) { super(msg); }
}

export const httpStats = { requests: 0, errors: 0, rateLimited: 0, byHost: {} as Record<string, { n: number; err: number; lastMs: number }> };

export async function fetchJson<T = any>(url: string, opts: { timeoutMs?: number; retries?: number; headers?: Record<string, string>; text?: boolean } = {}): Promise<T> {
  const host = new URL(url).host;
  const lim = LIMITS[host] ?? [5, 5];
  if (!buckets.has(host)) buckets.set(host, new TokenBucket(lim[0], lim[1]));
  const retries = opts.retries ?? 2;
  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    await buckets.get(host)!.take();
    const t0 = now();
    httpStats.requests++;
    const hs = (httpStats.byHost[host] ??= { n: 0, err: 0, lastMs: 0 });
    hs.n++;
    try {
      const res = await fetch(url, {
        headers: { 'User-Agent': 'AXON-Terminal/0.1 (local research client)', Accept: 'application/json, application/xml, text/xml, */*', ...(opts.headers ?? {}) },
        signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
      });
      hs.lastMs = now() - t0;
      if (res.status === 429) { httpStats.rateLimited++; throw new HttpError(429, `rate limited by ${host}`); }
      if (!res.ok) throw new HttpError(res.status, `${host} HTTP ${res.status}`);
      return (opts.text ? await res.text() : await res.json()) as T;
    } catch (e) {
      lastErr = e;
      httpStats.errors++;
      hs.err++;
      const status = (e as HttpError).status;
      if (status && status >= 400 && status < 500 && status !== 429) break; // client errors are not retried
      if (attempt < retries) await sleep(backoff(attempt, 500, 5000));
    }
  }
  throw lastErr;
}

/** Rolling latency/percentile tracker. */
export class Percentiles {
  private buf: number[] = [];
  constructor(private cap = 1000) {}
  add(x: number) { if (!Number.isFinite(x)) return; this.buf.push(x); if (this.buf.length > this.cap) this.buf.shift(); }
  p(q: number): number | null {
    if (!this.buf.length) return null;
    const s = [...this.buf].sort((a, b) => a - b);
    return s[Math.min(s.length - 1, Math.floor(q * s.length))];
  }
  get count() { return this.buf.length; }
}

/** Simple sliding-window rate counter (events per second over last `windowMs`). */
export class RateCounter {
  private ts: number[] = [];
  constructor(private windowMs = 10_000) {}
  hit(t = now()) { this.ts.push(t); this.trim(t); }
  rate(t = now()) { this.trim(t); return this.ts.length / (this.windowMs / 1000); }
  private trim(t: number) { while (this.ts.length && this.ts[0] < t - this.windowMs) this.ts.shift(); }
}

export const fmtUsd = (x: number) => (Math.abs(x) >= 1e9 ? `$${(x / 1e9).toFixed(2)}B` : Math.abs(x) >= 1e6 ? `$${(x / 1e6).toFixed(2)}M` : Math.abs(x) >= 1e3 ? `$${(x / 1e3).toFixed(1)}K` : `$${x.toFixed(2)}`);
