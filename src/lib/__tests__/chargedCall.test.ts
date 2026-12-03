import test from 'node:test';
import assert from 'node:assert/strict';
import { createChargedCaller, isSystemFault } from '@/lib/chargedCall';

function make(results: Array<{ parsed: unknown; cancelled?: boolean; finishReason?: string }>, allow = true) {
  const log = { charges: 0, refunds: 0, calls: 0 };
  let i = 0;
  const fn = createChargedCaller({
    charge: async () => { log.charges++; return allow; },
    onBlocked: () => { throw new Error('blocked'); },
    refund: async () => { log.refunds++; },
    call: async () => { log.calls++; return results[Math.min(i++, results.length - 1)]; },
  });
  return { fn, log };
}

test('charges once across several calls', async () => {
  const { fn, log } = make([{ parsed: {} }]);
  await fn(); await fn(); await fn();
  assert.deepEqual(log, { charges: 1, refunds: 0, calls: 3 });
});

test('blocked charge never calls the provider', async () => {
  const { fn, log } = make([{ parsed: {} }], false);
  await assert.rejects(() => fn(), /blocked/);
  assert.equal(log.calls, 0);
  assert.equal(log.refunds, 0);
});

test('system fault refunds exactly once even with repeated failures', async () => {
  const { fn, log } = make([{ parsed: null }, { parsed: null }]);
  await fn(); await fn();
  assert.equal(log.refunds, 1);
});

test('cancel and content blocks are not refunded', async () => {
  for (const r of [{ parsed: null, cancelled: true }, { parsed: null, finishReason: 'SAFETY' }, { parsed: null, finishReason: 'prohibited_content' }]) {
    const { fn, log } = make([r]);
    await fn();
    assert.equal(log.refunds, 0);
  }
  assert.equal(isSystemFault({ parsed: null, finishReason: 'MAX_TOKENS' }), true);
  assert.equal(isSystemFault({ parsed: { a: 1 } }), false);
});

test('a refund failure does not break the request', async () => {
  const fn = createChargedCaller({
    charge: async () => true,
    onBlocked: () => { throw new Error('x'); },
    refund: async () => { throw new Error('db down'); },
    call: async () => ({ parsed: null }),
  });
  assert.deepEqual(await fn(), { parsed: null });
});
