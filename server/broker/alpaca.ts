// Alpaca PAPER trading client. It can only ever reach Alpaca's paper endpoint:
//  - the trading base URL is a constant; if APCA_API_BASE_URL points anywhere else, the client refuses to start
//  - verify() refuses any account whose number does not start with "PA" (Alpaca's paper account prefix)
// Keys come from APCA_API_KEY_ID / APCA_API_SECRET_KEY (Bun loads .env). They are sent only as request headers to
// the two Alpaca hosts below, and never logged, stored, or returned by any AXON API. Error messages carry the HTTP
// status and Alpaca's message only.

export const PAPER_BASE = 'https://paper-api.alpaca.markets';
export const DATA_BASE = 'https://data.alpaca.markets';

export class AlpacaError extends Error {
  constructor(public status: number, msg: string, public method = 'GET') { super(msg); }
}

/** Alpaca refuses crypto orders worth less than this ("cost basis must be >= minimal amount of order 10"). */
export const MIN_NOTIONAL_USD = 10;

// Alpaca crypto quantities and prices step in increments (currently 0.000000001). Float division makes
// floor(23786.6 / 1e-9) land one step low, so snap to the nearest step first when within float noise.
const steps = (x: number, inc: number) => { const r = x / inc, n = Math.round(r); return Math.abs(r - n) <= Math.max(1e-6, Math.abs(n) * 1e-12) ? n : r; };
export const decimalsOf = (inc: number) => (inc > 0 ? Math.min(9, Math.max(0, Math.ceil(-Math.log10(inc) - 1e-9))) : 9);
export const floorTo = (x: number, inc: number) => (inc > 0 ? +(Math.floor(steps(x, inc)) * inc).toFixed(decimalsOf(inc)) : x);
export const ceilTo = (x: number, inc: number) => (inc > 0 ? +(Math.ceil(steps(x, inc)) * inc).toFixed(decimalsOf(inc)) : x);
/** Plain decimal string for the API (never exponent notation like "5e-7"), trailing zeros removed. */
export const fmtTo = (x: number, inc: number) => x.toFixed(decimalsOf(inc)).replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '');

export interface AlpacaAccount {
  id: string; account_number: string; status: string; crypto_status?: string; currency: string;
  cash: string; equity: string; buying_power: string; non_marginable_buying_power?: string;
}
export interface AlpacaAsset { symbol: string; tradable: boolean; status: string; min_order_size?: string; min_trade_increment?: string; price_increment?: string }
export interface AlpacaOrder {
  id: string; client_order_id: string; status: string; symbol: string; side: 'buy' | 'sell'; type: string; qty: string | null;
  filled_qty: string; filled_avg_price: string | null; limit_price: string | null; created_at: string; updated_at?: string;
}
export interface AlpacaPosition { symbol: string; qty: string; qty_available?: string; avg_entry_price: string; asset_class?: string }
export interface AlpacaQuote { bp: number; bs: number; ap: number; as: number; t: string }
export interface NewOrder {
  symbol: string; qty: string; side: 'buy' | 'sell'; type: 'market' | 'limit'; time_in_force: 'gtc' | 'ioc' | 'day';
  limit_price?: string; client_order_id: string;
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

/** Keys + safety configuration read from the environment. Returns why the client cannot run, if it cannot. */
export function alpacaConfigFromEnv(env: Record<string, string | undefined> = process.env):
  { ok: true; keyId: string; secret: string } | { ok: false; state: 'off' | 'no_keys' | 'refused'; reason: string } {
  if ((env.AXON_ALPACA ?? '').toLowerCase() === 'off') return { ok: false, state: 'off', reason: 'disabled with AXON_ALPACA=off' };
  const base = env.APCA_API_BASE_URL?.trim();
  if (base && base.replace(/\/+$/, '').replace(/\/v2$/, '') !== PAPER_BASE) {
    return { ok: false, state: 'refused', reason: `APCA_API_BASE_URL is set to a non-paper endpoint; AXON only connects to ${PAPER_BASE} and will not start the Alpaca mirror` };
  }
  const keyId = env.APCA_API_KEY_ID?.trim(), secret = env.APCA_API_SECRET_KEY?.trim();
  if (!keyId || !secret) return { ok: false, state: 'no_keys', reason: 'no Alpaca paper keys: set APCA_API_KEY_ID and APCA_API_SECRET_KEY in .env (see .env.example), then restart' };
  return { ok: true, keyId, secret };
}

export const slashSymbol = (s: string) => (s.includes('/') ? s : s.replace(/(USD|USDT|USDC)$/, '/$1'));
export const flatSymbol = (s: string) => s.replace('/', '');

export class AlpacaClient {
  requests = 0;
  constructor(private keyId: string, private secret: string, private fetcher: FetchLike = fetch, private timeoutMs = 10_000) {}

  private async call<T>(base: string, path: string, init: { method?: string; body?: unknown; okStatuses?: number[] } = {}): Promise<T> {
    this.requests++;
    const res = await this.fetcher(`${base}${path}`, {
      method: init.method ?? 'GET',
      headers: { 'APCA-API-KEY-ID': this.keyId, 'APCA-API-SECRET-KEY': this.secret, accept: 'application/json', ...(init.body ? { 'content-type': 'application/json' } : {}) },
      body: init.body ? JSON.stringify(init.body) : undefined,
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    const text = await res.text();
    if (!res.ok && !(init.okStatuses ?? []).includes(res.status)) {
      let msg = text.slice(0, 200);
      try { msg = JSON.parse(text).message ?? msg; } catch {}
      throw new AlpacaError(res.status, `Alpaca ${init.method ?? 'GET'} ${path.split('?')[0]} → ${res.status}: ${msg}`, init.method ?? 'GET');
    }
    return (text ? JSON.parse(text) : null) as T;
  }

  /** Fetch the account and refuse anything that is not an Alpaca paper account. */
  async verify(): Promise<AlpacaAccount> {
    const a = await this.account();
    if (!a?.account_number?.startsWith('PA')) throw new AlpacaError(0, 'refusing: this is not an Alpaca paper account (paper account numbers start with "PA")');
    return a;
  }
  account() { return this.call<AlpacaAccount>(PAPER_BASE, '/v2/account'); }
  cryptoAssets() { return this.call<AlpacaAsset[]>(PAPER_BASE, '/v2/assets?asset_class=crypto&status=active'); }
  positions() { return this.call<AlpacaPosition[]>(PAPER_BASE, '/v2/positions'); }
  openOrders() { return this.call<AlpacaOrder[]>(PAPER_BASE, '/v2/orders?status=open&limit=500'); }
  submitOrder(o: NewOrder) { return this.call<AlpacaOrder>(PAPER_BASE, '/v2/orders', { method: 'POST', body: o }); }
  orderByClientId(clientOrderId: string) { return this.call<AlpacaOrder>(PAPER_BASE, `/v2/orders:by_client_order_id?client_order_id=${encodeURIComponent(clientOrderId)}`); }
  getOrder(id: string) { return this.call<AlpacaOrder>(PAPER_BASE, `/v2/orders/${encodeURIComponent(id)}`); }
  /** 204 on success; 422 when the order is no longer cancelable (already filled or cancelled). */
  async cancelOrder(id: string) { await this.call<null>(PAPER_BASE, `/v2/orders/${encodeURIComponent(id)}`, { method: 'DELETE', okStatuses: [422] }); }
  /** Market-sell the whole position. Returns the closing order. */
  closePosition(symbol: string) { return this.call<AlpacaOrder>(PAPER_BASE, `/v2/positions/${encodeURIComponent(flatSymbol(symbol))}`, { method: 'DELETE' }); }
  async latestQuote(symbol: string): Promise<AlpacaQuote | null> {
    const r = await this.call<{ quotes: Record<string, AlpacaQuote> }>(DATA_BASE, `/v1beta3/crypto/us/latest/quotes?symbols=${encodeURIComponent(symbol)}`);
    return r?.quotes?.[symbol] ?? null;
  }
}
