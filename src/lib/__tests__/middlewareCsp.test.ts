import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { middleware } from '../../middleware';

const env = process.env as Record<string, string | undefined>;
const saved = {
  NODE_ENV: env.NODE_ENV,
  SUPABASE_URL: env.SUPABASE_URL,
  NEXT_PUBLIC_R2_PUBLIC_URL: env.NEXT_PUBLIC_R2_PUBLIC_URL,
};
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
});

const call = (path: string, headers: Record<string, string> = {}) =>
  middleware(new NextRequest(`http://localhost${path}`, { headers }));

function directive(csp: string, name: string): string {
  const part = csp.split(';').map((p) => p.trim()).find((p) => p.startsWith(`${name} `));
  assert.ok(part, `missing CSP directive ${name}`);
  return part!;
}

describe('middleware: nonce-based CSP', () => {
  it('uses a per-request nonce and no unsafe-inline/unsafe-eval for scripts in production', () => {
    env.NODE_ENV = 'production';
    const a = call('/').headers.get('content-security-policy')!;
    const b = call('/').headers.get('content-security-policy')!;
    const scriptA = directive(a, 'script-src');
    const scriptB = directive(b, 'script-src');
    assert.match(scriptA, /^script-src 'self' 'nonce-[A-Za-z0-9+/=]+'$/);
    assert.notEqual(scriptA, scriptB, 'nonce must differ per request');
    assert.ok(!scriptA.includes('unsafe-inline'));
    assert.ok(!scriptA.includes('unsafe-eval'));
  });

  it('allows unsafe-eval only outside production (React refresh)', () => {
    env.NODE_ENV = 'development';
    const csp = call('/').headers.get('content-security-policy')!;
    assert.ok(directive(csp, 'script-src').includes("'unsafe-eval'"));
  });

  it('forwards the same nonce to the app via request headers', () => {
    env.NODE_ENV = 'production';
    const res = call('/');
    const csp = res.headers.get('content-security-policy')!;
    const nonce = /nonce-([A-Za-z0-9+/=]+)/.exec(csp)![1];
    assert.equal(res.headers.get('x-middleware-request-x-nonce'), nonce);
    assert.equal(res.headers.get('x-middleware-request-content-security-policy'), csp);
  });

  it('keeps the hardening directives', () => {
    env.NODE_ENV = 'production';
    const csp = call('/').headers.get('content-security-policy')!;
    assert.equal(directive(csp, 'object-src'), "object-src 'none'");
    assert.equal(directive(csp, 'frame-ancestors'), "frame-ancestors 'none'");
    assert.equal(directive(csp, 'base-uri'), "base-uri 'self'");
    assert.equal(directive(csp, 'form-action'), "form-action 'self'");
    assert.equal(directive(csp, 'default-src'), "default-src 'self'");
  });

  it('derives connect-src origins from env (DB / R2) and includes direct upload targets', () => {
    env.NODE_ENV = 'production';
    env.SUPABASE_URL = 'https://db.example.test/rest/v1';
    env.NEXT_PUBLIC_R2_PUBLIC_URL = 'https://media.example.test/';
    const connect = directive(call('/').headers.get('content-security-policy')!, 'connect-src');
    assert.ok(connect.includes('https://db.example.test'));
    assert.ok(connect.includes('https://media.example.test'));
    assert.ok(connect.includes('https://*.r2.cloudflarestorage.com'), 'presigned R2 PUT uploads');
    assert.ok(!connect.includes('/rest/v1'), 'origins only, no paths');
  });

  it('ignores malformed env URLs instead of throwing', () => {
    env.NODE_ENV = 'production';
    env.SUPABASE_URL = 'not a url';
    assert.doesNotThrow(() => call('/'));
  });
});

describe('middleware: request filtering and headers', () => {
  it('blocks path traversal, script injection and union-select probes', () => {
    // Path-segment `..` is normalised away by the URL parser before the middleware runs;
    // encoded traversal in the query string is what the filter still has to catch.
    for (const p of ['/x?q=..%2f..%2fetc', '/x?q=<script>alert(1)</script>', '/x?u=javascript:alert(1)', '/x?q=1%20UNION%20SELECT%20*']) {
      assert.equal(call(p).status, 403, p);
    }
  });

  it('rejects malformed percent-encoding with 400', () => {
    assert.equal(call('/x?q=%E0%A4%A').status, 400);
  });

  it('passes normal requests through and generates a request id', () => {
    const res = call('/api/food/search?q=cottage');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('x-spot-request-id')!, /^[0-9a-f-]{36}$/);
  });

  it('echoes a valid client request id and replaces an invalid one', () => {
    assert.equal(call('/', { 'x-spot-request-id': 'abcd1234-ok' }).headers.get('x-spot-request-id'), 'abcd1234-ok');
    const replaced = call('/', { 'x-spot-request-id': 'bad id!' }).headers.get('x-spot-request-id')!;
    assert.notEqual(replaced, 'bad id!');
  });

  it('marks API responses as no-store but not pages', () => {
    assert.match(call('/api/data').headers.get('cache-control')!, /no-store/);
    assert.equal(call('/').headers.get('cache-control'), null);
  });
});
