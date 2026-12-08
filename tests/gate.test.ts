// Password gate for the internet-facing (Fly.io) deployment: off without AXON_PASSWORD; with it, only a session
// cookie issued by POST /login opens the app, the API and the WebSocket. Sessions expire, forged or stale cookies fail,
// and wrong passwords are rate limited.
import { describe, expect, test } from 'bun:test';
import { createGate } from '../server/api/gate';
import { isLocalOrigin } from '../server/api/http';

const PW = 'correct horse battery';
const req = (path: string, init: RequestInit = {}) => new Request(`https://axon.test${path}`, init);
const run = (g: ReturnType<typeof createGate>, path: string, init: RequestInit = {}) => g.handle(req(path, init), new URL(`https://axon.test${path}`));
const login = (g: ReturnType<typeof createGate>, password: string, ip = '1.2.3.4') =>
  run(g, '/login', { method: 'POST', body: new URLSearchParams({ password }), headers: { 'content-type': 'application/x-www-form-urlencoded', 'fly-client-ip': ip } });
const cookieFrom = (r: Response) => r.headers.get('set-cookie')!.split(';')[0];

describe('gate', () => {
  test('off without a password: everything passes through', async () => {
    const g = createGate('');
    expect(g.on).toBe(false);
    expect(await run(g, '/api/health')).toBeNull();
  });

  test('no cookie: pages redirect to /login, API and WebSocket get 401, /healthz stays open', async () => {
    const g = createGate(PW);
    expect((await run(g, '/'))!.status).toBe(303);
    expect((await run(g, '/'))!.headers.get('location')).toBe('/login');
    expect((await run(g, '/api/health'))!.status).toBe(401);
    expect((await run(g, '/ws'))!.status).toBe(401);
    expect(await run(g, '/healthz')).toBeNull();
    expect((await run(g, '/login'))!.status).toBe(200);
  });

  test('right password issues a Secure HttpOnly cookie that opens everything', async () => {
    const g = createGate(PW);
    const r = (await login(g, PW))!;
    expect(r.status).toBe(303);
    const sc = r.headers.get('set-cookie')!;
    expect(sc).toContain('HttpOnly');
    expect(sc).toContain('Secure');
    expect(sc).toContain('SameSite=Lax');
    const headers = { cookie: cookieFrom(r) };
    expect(await run(g, '/', { headers })).toBeNull();
    expect(await run(g, '/api/health', { headers })).toBeNull();
    expect(await run(g, '/ws', { headers })).toBeNull();
  });

  test('wrong password, forged cookie, cookie from another password, expired cookie: all refused', async () => {
    let t = 1_000_000;
    const g = createGate(PW, () => t);
    expect((await login(g, 'nope'))!.status).toBe(401);
    expect((await run(g, '/api/x', { headers: { cookie: 'axon_session=99999999999999.forged' } }))!.status).toBe(401);
    const other = cookieFrom((await login(createGate('another password!'), 'another password!'))!);
    expect((await run(g, '/api/x', { headers: { cookie: other } }))!.status).toBe(401);
    const c = cookieFrom((await login(g, PW, '9.9.9.9'))!);
    expect(await run(g, '/api/x', { headers: { cookie: c } })).toBeNull();
    t += 31 * 24 * 3600_000;
    expect((await run(g, '/api/x', { headers: { cookie: c } }))!.status).toBe(401);
  });

  test('wrong passwords lock that IP out, even for the right password, for 15 minutes', async () => {
    let t = 0;
    const g = createGate(PW, () => t);
    for (let i = 0; i < 8; i++) expect((await login(g, 'guess' + i, '6.6.6.6'))!.status).toBe(401);
    expect((await login(g, PW, '6.6.6.6'))!.status).toBe(429);
    expect((await login(g, PW, '7.7.7.7'))!.status).toBe(303); // other clients unaffected
    t += 16 * 60_000;
    expect((await login(g, PW, '6.6.6.6'))!.status).toBe(303);
  });
});

describe('public origin', () => {
  test('only the configured deployment origin is accepted besides local ones', () => {
    const prev = process.env.AXON_PUBLIC_ORIGIN;
    process.env.AXON_PUBLIC_ORIGIN = 'https://axon-98c10c.fly.dev';
    expect(isLocalOrigin('https://axon-98c10c.fly.dev')).toBe(true);
    expect(isLocalOrigin('https://axon-98c10c.fly.dev.evil.com')).toBe(false);
    expect(isLocalOrigin('https://evil.fly.dev')).toBe(false);
    if (prev === undefined) delete process.env.AXON_PUBLIC_ORIGIN; else process.env.AXON_PUBLIC_ORIGIN = prev;
    expect(isLocalOrigin('https://axon-98c10c.fly.dev')).toBe(false);
  });
});
