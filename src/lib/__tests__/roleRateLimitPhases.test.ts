import test from 'node:test';
import assert from 'node:assert/strict';

// No SUPABASE_* env: the persistent limiter is unavailable and falls back to memory.
delete process.env.SUPABASE_URL;
delete process.env.NEXT_PUBLIC_SUPABASE_URL;
delete process.env.SUPABASE_SERVICE_ROLE_KEY;

test('minute phase never touches hour/day; persistent phase never touches the minute window', async () => {
  const { consumeRoleRateLimit, refundRoleRateLimit, ROLE_RATE_LIMIT_POLICIES } = await import('@/lib/roleRateLimit');
  const user = { id: 'phase-user-1', role: 'trainee' as const };
  const q = ROLE_RATE_LIMIT_POLICIES.ai_analyze.byRole.trainee;

  // Burn far more minute hits than the minute quota allows in 'persistent' phase: must all pass.
  for (let i = 0; i < q.perMinute + 2; i++) {
    const r = await consumeRoleRateLimit(user, 'ai_analyze', 'persistent');
    if (i < q.perHour) assert.equal(r.allowed, true, `persistent call ${i}`);
  }
  // The minute phase has its own, untouched window.
  const m = await consumeRoleRateLimit({ id: 'phase-user-2', role: 'trainee' }, 'ai_analyze', 'minute');
  assert.equal(m.allowed, true);
  assert.equal(m.remainingHour, undefined);

  for (let i = 0; i < q.perMinute; i++) {
    await consumeRoleRateLimit({ id: 'phase-user-3', role: 'trainee' }, 'ai_analyze', 'minute');
  }
  const over = await consumeRoleRateLimit({ id: 'phase-user-3', role: 'trainee' }, 'ai_analyze', 'minute');
  assert.equal(over.allowed, false);
  assert.equal(over.blockedWindow, 'minute');

  // Without the DB function nothing is refunded (fail-open, no throw).
  assert.equal(await refundRoleRateLimit(user, 'ai_analyze'), false);
});
