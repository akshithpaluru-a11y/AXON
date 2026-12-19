// Minimal router + local-only security. The server binds to 127.0.0.1. Mutating requests must carry the
// X-AXON-Client header (not sendable cross-origin without a CORS preflight, which we never grant) and, when
// an Origin is present, it must be a local origin. Mutations are rate limited. No secrets are ever returned.
import { log } from '../core/util';

export type Handler = (req: Request, params: Record<string, string>, url: URL) => unknown | Promise<unknown>;
interface Route { method: string; parts: string[]; h: Handler }
const routes: Route[] = [];

export const get = (path: string, h: Handler) => routes.push({ method: 'GET', parts: path.split('/').filter(Boolean), h });
export const post = (path: string, h: Handler) => routes.push({ method: 'POST', parts: path.split('/').filter(Boolean), h });
export const put = (path: string, h: Handler) => routes.push({ method: 'PUT', parts: path.split('/').filter(Boolean), h });
export const del = (path: string, h: Handler) => routes.push({ method: 'DELETE', parts: path.split('/').filter(Boolean), h });

/** The public read-only demo (AXON_DEMO=1, the Hugging Face Space): anyone may look, nobody may change anything. */
export const isDemo = (env: Record<string, string | undefined> = process.env) => env.AXON_DEMO === '1';
export const DEMO_REFUSAL = 'This is a read-only public demo of AXON, so buttons and settings are switched off. Run AXON on your own computer to use them: github.com/akshithpaluru-a11y/AXON';

export class ApiError extends Error { constructor(public status: number, msg: string) { super(msg); } }

const LOCAL_ORIGIN = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/;
/** A local origin, or the deployment's own public origin (AXON_PUBLIC_ORIGIN, e.g. https://axon-x.fly.dev). */
export const isLocalOrigin = (o: string | null) => !o || LOCAL_ORIGIN.test(o) || (!!process.env.AXON_PUBLIC_ORIGIN && o === process.env.AXON_PUBLIC_ORIGIN);

const bucket = { tokens: 60, last: Date.now() };
function allowMutation() {
  const t = Date.now();
  bucket.tokens = Math.min(60, bucket.tokens + ((t - bucket.last) / 1000) * 6);
  bucket.last = t;
  if (bucket.tokens < 1) return false;
  bucket.tokens -= 1;
  return true;
}

// No replacer: JSON.stringify already writes NaN and ±Infinity as null (identical bytes), and a replacer function is
// called for every key and value, which made each response 2-6x slower to serialize.
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
  status, headers: { 'content-type': 'application/json', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' },
});

export async function body<T = any>(req: Request): Promise<T> {
  const text = await req.text();
  if (text.length > 256_000) throw new ApiError(413, 'body too large');
  try { return (text ? JSON.parse(text) : {}) as T; } catch { throw new ApiError(400, 'invalid JSON'); }
}

export async function dispatch(req: Request, url: URL): Promise<Response> {
  const method = req.method;
  if (method !== 'GET' && isDemo()) return json({ error: DEMO_REFUSAL, demo: true }, 403);
  if (method !== 'GET') {
    if (req.headers.get('x-axon-client') !== '1') return json({ error: 'missing X-AXON-Client header' }, 403);
    if (!isLocalOrigin(req.headers.get('origin'))) return json({ error: 'cross-origin request refused' }, 403);
    if (!allowMutation()) return json({ error: 'rate limited' }, 429);
  }
  const parts = url.pathname.split('/').filter(Boolean).slice(1); // drop "api"
  for (const r of routes) {
    if (r.method !== method || r.parts.length !== parts.length) continue;
    const params: Record<string, string> = {};
    let ok = true;
    for (let i = 0; i < parts.length; i++) {
      if (r.parts[i].startsWith(':')) params[r.parts[i].slice(1)] = decodeURIComponent(parts[i]);
      else if (r.parts[i] !== parts[i]) { ok = false; break; }
    }
    if (!ok) continue;
    try {
      const out = await r.h(req, params, url);
      return out instanceof Response ? out : json(out ?? { ok: true });
    } catch (e) {
      const status = e instanceof ApiError ? e.status : 400;
      if (!(e instanceof ApiError)) log('warn', 'api', `${method} ${url.pathname}: ${(e as Error).message}`);
      return json({ error: (e as Error).message }, status);
    }
  }
  return json({ error: 'not found' }, 404);
}

export const q = (url: URL, k: string) => url.searchParams.get(k);
export const qn = (url: URL, k: string, d: number, min = 1, max = 5000) => {
  const v = Number(url.searchParams.get(k));
  return Number.isFinite(v) && url.searchParams.has(k) ? Math.max(min, Math.min(max, v)) : d;
};
export function need(v: string | null | undefined, name: string): string { if (!v) throw new ApiError(400, `missing ${name}`); return v; }
