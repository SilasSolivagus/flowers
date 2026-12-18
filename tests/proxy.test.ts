import { describe, expect, it } from 'vitest';
import { NextRequest } from 'next/server';
import proxy from '../proxy.js';
import { SESSION_COOKIE, signSession } from '../src/core/auth/session-token.js';
import { sessionSecret } from '../src/core/auth/session.js';

describe('proxy auth gate', () => {
  it('passes through when flowers_session cookie is valid', () => {
    const token = signSession('alice', 1, sessionSecret());
    const req = new NextRequest('https://flower.dirctable.com/?scope=all', {
      headers: { cookie: `${SESSION_COOKIE}=${token}` },
    });
    const res = proxy(req);
    expect(res.status).toBe(200);
    expect(res.headers.get('x-middleware-next')).toBe('1');
  });

  it('redirects unauthenticated page GET to /login without query string', () => {
    const req = new NextRequest('https://flower.dirctable.com/?scope=all');
    const res = proxy(req);
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toBe('https://flower.dirctable.com/login');
  });

  it('returns 401 instead of 307 for unauthenticated Server Action POST', () => {
    const req = new NextRequest('https://flower.dirctable.com/?scope=all', {
      method: 'POST',
      headers: { 'next-action': 'deadbeef1234' },
    });
    const res = proxy(req);
    expect(res.status).toBe(401);
    expect(res.headers.get('location')).toBeNull();
  });

  it('returns 401 for Server Action POST with expired or forged cookie', () => {
    const expired = signSession('alice', 1, sessionSecret(), Date.now() - 60_000, 1_000);
    const req = new NextRequest('https://flower.dirctable.com/?owner=abc', {
      method: 'POST',
      headers: {
        'next-action': 'deadbeef1234',
        cookie: `${SESSION_COOKIE}=${expired}`,
      },
    });
    const res = proxy(req);
    expect(res.status).toBe(401);
    expect(res.headers.get('location')).toBeNull();
  });

  it('returns 401 instead of 307 for unauthenticated /api/* GET', () => {
    const req = new NextRequest('https://flower.dirctable.com/api/live/status?only=jobs');
    const res = proxy(req);
    expect(res.status).toBe(401);
    expect(res.headers.get('location')).toBeNull();
  });
});
