import { test } from 'node:test';
import assert from 'node:assert/strict';

test('uploadR2Object sends an explicit Content-Length on PUT', async () => {
  const env = process.env as Record<string, string | undefined>;
  env.CLOUDFLARE_ACCOUNT_ID = 'acct123';
  env.R2_ACCESS_KEY_ID = 'AKIATEST';
  env.R2_SECRET_ACCESS_KEY = 'secret';
  const seen: { method: string; length: string | null; signed: string | null }[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const req = input instanceof Request ? input : new Request(input as string, init);
    seen.push({
      method: req.method,
      length: req.headers.get('content-length'),
      signed: req.headers.get('authorization'),
    });
    return new Response('', { status: 200, headers: { etag: '"x"' } });
  }) as typeof fetch;
  try {
    const { uploadR2Object } = await import('@/lib/r2Storage');
    const big = Buffer.alloc(5000, 7);
    const res = await uploadR2Object({
      bucket: 'b',
      key: 'k/a.png',
      body: big.subarray(10, 4010),
      contentType: 'image/png',
    });
    assert.equal(res.ok, true);
    assert.equal(seen[0].method, 'PUT');
    assert.equal(seen[0].length, '4000');
    assert.match(seen[0].signed || '', /AWS4-HMAC-SHA256/);
  } finally {
    globalThis.fetch = realFetch;
  }
});
