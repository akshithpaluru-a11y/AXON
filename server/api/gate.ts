// Password gate for an AXON reachable from the internet (the Fly.io deployment). On the Mac AXON binds 127.0.0.1 and
// this is off. With AXON_PASSWORD set, every request except /login, /logout and /healthz needs a session cookie that
// POST /login issues: `${expiry}.${HMAC(key, expiry)}`, where key is derived from the password. Changing the password
// therefore signs everyone out. The cookie is HttpOnly + Secure + SameSite=Lax, and the existing X-AXON-Client header
// and Origin checks still apply to mutations, so a cross-site page can neither read nor drive the API.
// Failed logins are rate limited per client IP and globally.
import { createHmac, timingSafeEqual } from 'node:crypto';
import { log } from '../core/util';

const COOKIE = 'axon_session';
const SESSION_MS = 30 * 24 * 3600_000;
const WINDOW_MS = 15 * 60_000;
const MAX_FAILS_PER_IP = 8;
const MAX_FAILS_GLOBAL = 40;
export const MIN_PASSWORD_LEN = 12;

export interface Gate { on: boolean; handle(req: Request, url: URL): Promise<Response | null> }

const eq = (a: string, b: string) => { const x = Buffer.from(a), y = Buffer.from(b); return x.length === y.length && timingSafeEqual(x, y); };
const cookieOf = (req: Request) => {
  for (const part of (req.headers.get('cookie') ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === COOKIE) return v.join('=');
  }
  return null;
};
const clientIp = (req: Request) => req.headers.get('fly-client-ip') ?? req.headers.get('x-forwarded-for')?.split(',')[0]?.trim() ?? 'local';

export function createGate(password = process.env.AXON_PASSWORD ?? '', clock = () => Date.now()): Gate {
  if (!password) return { on: false, handle: async () => null };
  const key = createHmac('sha256', password).update('axon-session-v1').digest();
  const sign = (exp: number) => createHmac('sha256', key).update(String(exp)).digest('base64url');
  const valid = (tok: string | null) => {
    if (!tok) return false;
    const [exp, mac] = tok.split('.');
    const n = Number(exp);
    return Number.isFinite(n) && n > clock() && !!mac && eq(mac, sign(n));
  };
  const fails = new Map<string, number[]>();
  const recent = (ts: number[] | undefined) => (ts ?? []).filter((t) => clock() - t < WINDOW_MS);
  const locked = (ip: string) => recent(fails.get(ip)).length >= MAX_FAILS_PER_IP || [...fails.values()].reduce((s, ts) => s + recent(ts).length, 0) >= MAX_FAILS_GLOBAL;

  return {
    on: true,
    async handle(req, url) {
      const path = url.pathname;
      if (path === '/healthz') return null;
      if (path === '/logout') return new Response(null, { status: 303, headers: { location: '/login', 'set-cookie': `${COOKIE}=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax` } });
      if (path === '/login') {
        if (req.method === 'GET') return page(valid(cookieOf(req)) ? 'You are signed in. <a href="/">Open AXON</a>' : '');
        if (req.method !== 'POST') return new Response('method not allowed', { status: 405 });
        const ip = clientIp(req);
        if (locked(ip)) return page('Too many wrong passwords. Wait 15 minutes and try again.', 429);
        const form = new URLSearchParams((await req.text()).slice(0, 4096));
        if (!eq(form.get('password') ?? '', password)) {
          fails.set(ip, [...recent(fails.get(ip)), clock()]);
          log('warn', 'gate', `failed sign-in from ${ip}`);
          return page('Wrong password.', 401);
        }
        fails.delete(ip);
        const exp = clock() + SESSION_MS;
        return new Response(null, { status: 303, headers: { location: '/', 'set-cookie': `${COOKIE}=${exp}.${sign(exp)}; Path=/; Max-Age=${SESSION_MS / 1000}; HttpOnly; Secure; SameSite=Lax` } });
      }
      if (valid(cookieOf(req))) return null;
      if (path.startsWith('/api/') || path === '/ws') return new Response(JSON.stringify({ error: 'sign in at /login' }), { status: 401, headers: { 'content-type': 'application/json' } });
      return new Response(null, { status: 303, headers: { location: '/login' } });
    },
  };
}

function page(msg: string, status = 200) {
  return new Response(`<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>AXON · sign in</title><style>
html,body{height:100%;margin:0;background:#07090c;color:#c9d1d9;font:13px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace}
body{display:grid;place-items:center}form{width:300px;border:1px solid #1c232c;background:#0b0f14;padding:22px}
h1{margin:0 0 4px;font-size:15px;letter-spacing:.3em;color:#fff}h1 b{color:#ff8f1f}p{margin:0 0 16px;color:#6b7785;font-size:11px}
input{box-sizing:border-box;width:100%;background:#05070a;border:1px solid #263040;color:#fff;padding:9px;font:inherit;outline:none}
input:focus{border-color:#ff8f1f}button{margin-top:10px;width:100%;padding:9px;background:#ff8f1f;color:#07090c;border:0;font:inherit;font-weight:700;letter-spacing:.15em;cursor:pointer}
.m{margin-top:12px;color:#ff4d61;font-size:11px}.m a{color:#ff8f1f}</style></head><body>
<form method="post" action="/login"><h1><b>▲</b> AXON</h1><p>paper-trading terminal · cloud</p>
<input type="password" name="password" placeholder="password" autofocus autocomplete="current-password">
<button type="submit">SIGN IN</button>${msg ? `<div class="m">${msg}</div>` : ''}</form></body></html>`,
  { status, headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-frame-options': 'DENY' } });
}
