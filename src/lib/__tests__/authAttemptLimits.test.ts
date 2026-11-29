import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRateLimitHeaders,
  consumeAuthAttemptLimits,
  ROLE_RATE_LIMIT_POLICIES,
  type RoleRateLimitResult,
} from '../roleRateLimit';

describe('consumeAuthAttemptLimits', () => {
  it('fails open when the DB limiter is unavailable (no Supabase configured)', async () => {
    const res = await consumeAuthAttemptLimits({ ip: '203.0.113.9', email: 'User@Test.local' });
    assert.deepEqual(res, { allowed: true, retryAfterSec: 0 });
  });

  it('also works without an email (register / IP-only path)', async () => {
    const res = await consumeAuthAttemptLimits({ ip: '203.0.113.9' });
    assert.equal(res.allowed, true);
  });
});

describe('buildRateLimitHeaders', () => {
  const base: RoleRateLimitResult = {
    allowed: false,
    role: 'trainee',
    scope: 'ai_analyze',
    quota: { perMinute: 3, perHour: 15, perDay: 35 },
    retryAfterSec: 42,
    remainingMinute: 0,
    remainingHour: 4,
    remainingDay: 9,
  };

  it('emits Retry-After only for blocked responses', () => {
    assert.equal(buildRateLimitHeaders(base)['Retry-After'], '42');
    assert.equal(buildRateLimitHeaders({ ...base, allowed: true })['Retry-After'], undefined);
    assert.equal(buildRateLimitHeaders({ ...base, retryAfterSec: 0 })['Retry-After'], undefined);
  });

  it('emits remaining counters for every known window', () => {
    const h = buildRateLimitHeaders(base);
    assert.equal(h['X-RateLimit-Remaining-Minute'], '0');
    assert.equal(h['X-RateLimit-Remaining-Hour'], '4');
    assert.equal(h['X-RateLimit-Remaining-Day'], '9');
  });
});

describe('ROLE_RATE_LIMIT_POLICIES invariants', () => {
  it('has monotonic quotas (minute <= hour <= day) and admin >= coach >= trainee for each scope', () => {
    for (const [scope, cfg] of Object.entries(ROLE_RATE_LIMIT_POLICIES)) {
      for (const role of ['trainee', 'coach', 'admin'] as const) {
        const q = cfg.byRole[role];
        assert.ok(q.perMinute <= q.perHour && q.perHour <= q.perDay, `${scope}/${role} windows`);
      }
      const { trainee, coach, admin } = cfg.byRole;
      assert.ok(trainee.perDay <= coach.perDay && coach.perDay <= admin.perDay, `${scope} role order (day)`);
      assert.ok(trainee.perMinute <= coach.perMinute && coach.perMinute <= admin.perMinute, `${scope} role order (minute)`);
    }
  });
});
