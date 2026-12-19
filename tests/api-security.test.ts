// Local API hardening: mutating requests need the client header and a local origin; non-finite numbers never leak.
import { describe, expect, test } from 'bun:test';
import { dispatch, isLocalOrigin, get, isDemo } from '../server/api/http';

get('/test/nan', () => ({ a: NaN, b: Infinity, c: 1 }));
const call = (method: string, path: string, headers: Record<string, string> = {}) =>
  dispatch(new Request(`http://127.0.0.1:7340/api${path}`, { method, headers, body: method === 'GET' ? undefined : '{}' }), new URL(`http://127.0.0.1:7340/api${path}`));

describe('api security', () => {
  test('POST without X-AXON-Client is refused', async () => expect((await call('POST', '/risk/kill')).status).toBe(403));
  test('POST from a foreign origin is refused even with the header', async () => {
    expect((await call('POST', '/risk/kill', { 'x-axon-client': '1', origin: 'https://evil.example' })).status).toBe(403);
  });
  test('POST with header and local origin reaches routing', async () => {
    expect((await call('POST', '/no/such/route', { 'x-axon-client': '1', origin: 'http://localhost:5173' })).status).toBe(404);
  });
  test('origin allow-list', () => {
    expect(isLocalOrigin('http://127.0.0.1:5173')).toBe(true);
    expect(isLocalOrigin('http://localhost.evil.com')).toBe(false);
    expect(isLocalOrigin('http://127.0.0.1.nip.io')).toBe(false);
  });
  test('the public demo refuses every change but still answers reads', async () => {
    process.env.AXON_DEMO = '1';
    try {
      const r = await call('POST', '/risk/kill', { 'x-axon-client': '1', origin: 'http://localhost:5173' });
      expect(r.status).toBe(403);
      expect((await r.json()).demo).toBe(true);
      for (const m of ['PUT', 'DELETE']) expect((await call(m, '/workspaces/x', { 'x-axon-client': '1' })).status).toBe(403);
      expect((await call('GET', '/test/nan')).status).toBe(200);
    } finally { delete process.env.AXON_DEMO; }
    expect(isDemo()).toBe(false);
  });
  test('NaN and Infinity serialize as null, never as invalid JSON', async () => {
    const r = await call('GET', '/test/nan');
    expect(await r.json()).toEqual({ a: null, b: null, c: 1 });
  });
});
