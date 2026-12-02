import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest, NextResponse } from 'next/server';
import { createStorageMutex } from '../offlineOutbox';
import { withTelemetryHandler } from '../telemetry/withApiTelemetry';
import { acquireMemoryLease, releaseMemoryLease } from '../supabase';
import { computeMealItemChanges } from '../mealHistory';
import type { LoggedFoodItem } from '@/types/nutrition';

describe('storage mutex survives a frozen page', () => {
  it('re-arms once when its timer fired much later than asked, so a slow-but-alive operation can still finish', async () => {
    let t = 0;
    const run = createStorageMutex(30, () => (t += 10_000)); // every clock read jumps 10 s: the page "was frozen"
    const slowButAlive = run(() => new Promise<string>((r) => setTimeout(() => r('done'), 45)));
    assert.equal(await slowButAlive, 'done');
  });

  it('still abandons an operation that never settles (after the single grace period)', async () => {
    let t = 0;
    const run = createStorageMutex(20, () => (t += 10_000));
    const started = Date.now();
    assert.equal(await run(() => new Promise<string>(() => {})), undefined);
    assert.ok(Date.now() - started >= 35, 'two periods elapsed');
    assert.equal(await run(async () => 'next'), 'next');
  });
});

describe('withTelemetryHandler body errors', () => {
  const mk = (body: string) =>
    new NextRequest('http://localhost/api/x', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-real-ip': '198.51.100.7' },
      body,
    });

  it('a malformed request body is a 400, not a 500', async () => {
    const h = withTelemetryHandler('/api/x', async (req) => {
      await req.json();
      return NextResponse.json({ ok: true });
    });
    assert.equal((await h(mk('{oops'))).status, 400);
    assert.equal((await h(mk('{"a":1}'))).status, 200);
  });

  it('JSON errors from anywhere else stay a 500 (server bugs must not look like client errors)', async () => {
    const h = withTelemetryHandler('/api/x', async () => {
      JSON.parse('{broken');
      return NextResponse.json({});
    });
    assert.equal((await h(mk('{}'))).status, 500);
  });

  it('a handler that catches the body error itself still sees a SyntaxError', async () => {
    const h = withTelemetryHandler('/api/x', async (req) => {
      try {
        await req.json();
      } catch (e) {
        return NextResponse.json({ syntax: e instanceof SyntaxError }, { status: 422 });
      }
      return NextResponse.json({});
    });
    const res = await h(mk('{oops'));
    assert.equal(res.status, 422);
    assert.deepEqual(await res.json(), { syntax: true });
  });
});

describe('in-process scraper lease', () => {
  it('blocks another owner until released or expired, never blocks the same owner', () => {
    assert.equal(acquireMemoryLease('src-a', 'w1', 60, 1_000), true);
    assert.equal(acquireMemoryLease('src-a', 'w2', 60, 2_000), false);
    assert.equal(acquireMemoryLease('src-a', 'w1', 60, 3_000), true);
    assert.equal(acquireMemoryLease('src-a', 'w2', 60, 1_000 + 61_000 + 3_000), true, 'expired');
    releaseMemoryLease('src-a', 'w2');
    assert.equal(acquireMemoryLease('src-a', 'w3', 60, 70_000), true, 'released');
    assert.equal(acquireMemoryLease('src-b', 'w9', 60), true, 'other sources are independent');
  });
});

describe('diff signature ignores component order', () => {
  const comp = (id: string): LoggedFoodItem =>
    ({ id, name: id, grams: 10, macros: { calories: 10, protein: 1, carbs: 1, fat: 1 } }) as unknown as LoggedFoodItem;
  const parent = (components: LoggedFoodItem[]): LoggedFoodItem =>
    ({ id: 'p', name: 'תבשיל', grams: 100, macros: { calories: 30, protein: 3, carbs: 3, fat: 3 }, components }) as unknown as LoggedFoodItem;
  it('a pure reorder of components is not an update; a real change still is', () => {
    assert.equal(computeMealItemChanges([parent([comp('a'), comp('b')])], [parent([comp('b'), comp('a')])]).length, 0);
    assert.equal(computeMealItemChanges([parent([comp('a'), comp('b')])], [parent([comp('a')])]).length, 1);
  });
});
