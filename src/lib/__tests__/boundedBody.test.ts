import test from 'node:test';
import assert from 'node:assert/strict';
import { readJsonBounded, exceedsDeclaredLimit } from '@/lib/boundedBody';

function req(body: string, headers: Record<string, string> = {}): Request {
  return new Request('http://localhost/x', { method: 'POST', body, headers });
}

test('readJsonBounded parses a small body', async () => {
  const r = await readJsonBounded(req('{"a":1}'), 100);
  assert.deepEqual(r, { ok: true, value: { a: 1 } });
});

test('readJsonBounded rejects by declared Content-Length without reading', async () => {
  const r = await readJsonBounded(req('{"a":1}', { 'content-length': '999999' }), 100);
  assert.deepEqual(r, { ok: false, reason: 'too_large' });
  assert.equal(exceedsDeclaredLimit(new Headers({ 'content-length': '101' }), 100), true);
  assert.equal(exceedsDeclaredLimit(new Headers(), 100), false);
});

test('readJsonBounded aborts a streamed body that exceeds the cap', async () => {
  const big = JSON.stringify({ x: 'y'.repeat(500) });
  const r = await readJsonBounded(req(big), 100);
  assert.deepEqual(r, { ok: false, reason: 'too_large' });
});

test('readJsonBounded reports invalid JSON', async () => {
  const r = await readJsonBounded(req('{nope'), 100);
  assert.deepEqual(r, { ok: false, reason: 'invalid_json' });
});
