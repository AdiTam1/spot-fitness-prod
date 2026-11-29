import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { NextRequest } from 'next/server';
import {
  checkRateLimit,
  generateSecureId,
  generateTemporaryPassword,
  getClientIp,
  hashPassword,
  passwordNeedsRehash,
  sanitizeNumber,
  sanitizeText,
  signSessionToken,
  signStepsSyncToken,
  verifyCsrfOrigin,
  verifyPassword,
  verifySessionToken,
  verifyStepsSyncToken,
} from '../serverAuth';
import type { AuthSessionUser } from '@/types/nutrition';

const env = process.env as Record<string, string | undefined>;
const savedEnv = { AUTH_SECRET: env.AUTH_SECRET, NODE_ENV: env.NODE_ENV };

function restoreEnv() {
  for (const [k, v] of Object.entries(savedEnv)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
}

const coach: AuthSessionUser = {
  id: 'coach-1',
  email: 'c@test.local',
  name: 'Coach',
  role: 'coach',
  status: 'active',
  sv: 3,
};

function legacyHmac(plain: string): string {
  return crypto.createHmac('sha256', 'spot-nutrition-os-salt-v1').update(plain.trim()).digest('hex');
}

describe('password hashing (scrypt + legacy compatibility)', () => {
  it('produces salted scrypt hashes that verify and differ per call', () => {
    const a = hashPassword('Secret-123');
    const b = hashPassword('Secret-123');
    assert.match(a, /^scrypt\$16384\$8\$1\$[0-9a-f]{32}\$[0-9a-f]{128}$/);
    assert.notEqual(a, b, 'random per-password salt');
    assert.equal(verifyPassword('Secret-123', a), true);
    assert.equal(verifyPassword('Secret-123', b), true);
  });

  it('rejects wrong, empty and whitespace-only passwords', () => {
    const h = hashPassword('Secret-123');
    assert.equal(verifyPassword('secret-123', h), false);
    assert.equal(verifyPassword('', h), false);
    assert.equal(verifyPassword('   ', h), false);
    assert.equal(verifyPassword('Secret-123', ''), false);
  });

  it('trims surrounding whitespace consistently on hash and verify', () => {
    const h = hashPassword('  pass word  ');
    assert.equal(verifyPassword('pass word', h), true);
    assert.equal(verifyPassword('  pass word', h), true);
  });

  it('still verifies legacy HMAC hashes and flags them for rehash', () => {
    const legacy = legacyHmac('oldpass');
    assert.equal(verifyPassword('oldpass', legacy), true);
    assert.equal(verifyPassword('wrong', legacy), false);
    assert.equal(passwordNeedsRehash(legacy), true);
  });

  it('still verifies legacy plaintext values and flags them for rehash', () => {
    assert.equal(verifyPassword('plain1234', 'plain1234'), true);
    assert.equal(verifyPassword('plain1235', 'plain1234'), false);
    assert.equal(passwordNeedsRehash('plain1234'), true);
  });

  it('does not flag scrypt hashes or empty values for rehash', () => {
    assert.equal(passwordNeedsRehash(hashPassword('x1')), false);
    assert.equal(passwordNeedsRehash(''), false);
  });

  it('rejects malformed or hostile scrypt parameters without throwing', () => {
    assert.equal(verifyPassword('a', 'scrypt$bad'), false);
    assert.equal(verifyPassword('a', 'scrypt$16384$8$1$zz$zz'), false);
    // N far above the allowed ceiling must be refused, not computed (DoS guard)
    assert.equal(verifyPassword('a', `scrypt$${2 ** 30}$8$1$${'00'.repeat(16)}$${'00'.repeat(64)}`), false);
    assert.equal(verifyPassword('a', `scrypt$16384$8$1$${'00'.repeat(16)}$`), false);
  });
});

describe('session tokens', () => {
  beforeEach(() => {
    env.AUTH_SECRET = 'unit-test-secret-1';
    env.NODE_ENV = 'test';
  });
  afterEach(restoreEnv);

  it('round-trips a signed session token', () => {
    const token = signSessionToken(coach);
    assert.deepEqual(verifySessionToken(token), coach);
  });

  it('rejects tampered payloads, tampered signatures and garbage', () => {
    const token = signSessionToken(coach);
    const [payload, sig] = token.split('.');
    const forged = Buffer.from(
      JSON.stringify({ user: { ...coach, role: 'admin' }, exp: Math.floor(Date.now() / 1000) + 999 })
    ).toString('base64url');
    assert.equal(verifySessionToken(`${forged}.${sig}`), null);
    assert.equal(verifySessionToken(`${payload}.${sig.slice(0, -2)}xx`), null);
    assert.equal(verifySessionToken('nodot'), null);
    assert.equal(verifySessionToken(undefined), null);
    assert.equal(verifySessionToken('a.b'), null);
  });

  it('rejects a token signed with a different secret', () => {
    const token = signSessionToken(coach);
    env.AUTH_SECRET = 'a-different-secret';
    assert.equal(verifySessionToken(token), null);
  });

  it('rejects expired tokens', () => {
    const payload = Buffer.from(
      JSON.stringify({ user: coach, exp: Math.floor(Date.now() / 1000) - 5 })
    ).toString('base64url');
    const sig = crypto.createHmac('sha256', 'unit-test-secret-1').update(payload).digest('base64url');
    assert.equal(verifySessionToken(`${payload}.${sig}`), null);
  });

  it('fails closed in production when AUTH_SECRET is missing', () => {
    const token = signSessionToken(coach);
    delete env.AUTH_SECRET;
    env.NODE_ENV = 'production';
    assert.throws(() => signSessionToken(coach), /AUTH_SECRET/);
    assert.equal(verifySessionToken(token), null);
  });

  it('allows a dev-only secret outside production', () => {
    delete env.AUTH_SECRET;
    env.NODE_ENV = 'development';
    const token = signSessionToken(coach);
    assert.deepEqual(verifySessionToken(token), coach);
  });
});

describe('steps-sync scoped token', () => {
  beforeEach(() => {
    env.AUTH_SECRET = 'unit-test-secret-1';
    env.NODE_ENV = 'test';
  });
  afterEach(restoreEnv);

  it('round-trips and carries the session version', () => {
    const t = signStepsSyncToken('trainee-9', 4);
    assert.deepEqual(verifyStepsSyncToken(t), { traineeId: 'trainee-9', sv: 4 });
  });

  it('is not accepted as a full session token and vice versa', () => {
    assert.equal(verifySessionToken(signStepsSyncToken('trainee-9', 1)), null);
    assert.equal(verifyStepsSyncToken(signSessionToken(coach)), null);
  });

  it('rejects tampering and empty input', () => {
    const t = signStepsSyncToken('trainee-9', 1);
    const [p, s] = t.split('.');
    const forgedPayload = Buffer.from(
      JSON.stringify({ scope: 'steps-sync', traineeId: 'someone-else', sv: 1, exp: 9999999999 })
    ).toString('base64url');
    assert.equal(verifyStepsSyncToken(`${forgedPayload}.${s}`), null);
    assert.equal(verifyStepsSyncToken(`${p}.x`), null);
    assert.equal(verifyStepsSyncToken(''), null);
    assert.equal(verifyStepsSyncToken(null), null);
  });
});

describe('getClientIp', () => {
  const req = (headers: Record<string, string>) =>
    new NextRequest('http://localhost/api/x', { headers });

  it('prefers platform-set headers over x-forwarded-for', () => {
    assert.equal(
      getClientIp(req({ 'x-vercel-forwarded-for': '1.1.1.1', 'x-forwarded-for': '9.9.9.9' })),
      '1.1.1.1'
    );
    assert.equal(getClientIp(req({ 'x-real-ip': '2.2.2.2', 'x-forwarded-for': '9.9.9.9' })), '2.2.2.2');
  });

  it('falls back to the first x-forwarded-for entry, then a constant', () => {
    assert.equal(getClientIp(req({ 'x-forwarded-for': '3.3.3.3, 4.4.4.4' })), '3.3.3.3');
    assert.equal(getClientIp(req({})), 'local-ip');
  });

  it('caps absurdly long header values', () => {
    assert.ok(getClientIp(req({ 'x-real-ip': 'a'.repeat(500) })).length <= 64);
  });
});

describe('verifyCsrfOrigin', () => {
  const req = (headers: Record<string, string>) =>
    new NextRequest('http://localhost/api/x', { method: 'POST', headers });

  it('accepts same-origin and header-less requests', () => {
    assert.equal(verifyCsrfOrigin(req({ origin: 'https://app.test', host: 'app.test' })), true);
    assert.equal(verifyCsrfOrigin(req({})), true);
    assert.equal(verifyCsrfOrigin(req({ 'sec-fetch-site': 'same-origin' })), true);
    assert.equal(verifyCsrfOrigin(req({ 'sec-fetch-site': 'none' })), true);
  });

  it('rejects cross-site requests and mismatched origins', () => {
    assert.equal(verifyCsrfOrigin(req({ 'sec-fetch-site': 'cross-site' })), false);
    assert.equal(verifyCsrfOrigin(req({ origin: 'https://evil.test', host: 'app.test' })), false);
    assert.equal(verifyCsrfOrigin(req({ origin: 'not a url', host: 'app.test' })), false);
  });
});

describe('sanitizers and ids', () => {
  it('sanitizeText strips angle brackets and javascript: and caps length', () => {
    assert.equal(sanitizeText('<b>hi</b>'), 'bhi/b');
    assert.equal(sanitizeText('JaVaScRiPt:alert(1)'), 'alert(1)');
    assert.equal(sanitizeText('  padded  '), 'padded');
    assert.equal(sanitizeText('x'.repeat(500), 10), 'xxxxxxxxxx');
    assert.equal(sanitizeText(123 as unknown), '');
    assert.equal(sanitizeText(null), '');
  });

  it('sanitizeNumber clamps and falls back on non-finite input', () => {
    assert.equal(sanitizeNumber('55', 0, 100, 1), 55);
    assert.equal(sanitizeNumber(-5, 0, 100, 1), 0);
    assert.equal(sanitizeNumber(1e9, 0, 100, 1), 100);
    assert.equal(sanitizeNumber('abc', 0, 100, 7), 7);
    assert.equal(sanitizeNumber(Infinity, 0, 100, 7), 7);
  });

  it('generateSecureId is prefixed and unique', () => {
    const a = generateSecureId('trainee');
    const b = generateSecureId('trainee');
    assert.match(a, /^trainee-[0-9a-f-]{36}$/);
    assert.notEqual(a, b);
  });
});

describe('generateTemporaryPassword', () => {
  it('has the requested length, no ambiguous characters, and is not repeated', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 200; i++) {
      const p = generateTemporaryPassword();
      assert.equal(p.length, 12);
      assert.match(p, /^[abcdefghjkmnpqrstuvwxyzABCDEFGHJKMNPQRSTUVWXYZ23456789]+$/);
      seen.add(p);
    }
    assert.equal(seen.size, 200);
    assert.equal(generateTemporaryPassword(20).length, 20);
  });

  it('is accepted by the password hasher round trip', () => {
    const p = generateTemporaryPassword();
    assert.equal(verifyPassword(p, hashPassword(p)), true);
  });
});

describe('checkRateLimit (in-memory)', () => {
  it('allows up to the limit then blocks with a retry hint', () => {
    const key = `test-${Date.now()}-${Math.random()}`;
    for (let i = 0; i < 3; i++) {
      const r = checkRateLimit(key, 3, 60);
      assert.equal(r.allowed, true);
      assert.equal(r.remaining, 2 - i);
    }
    const blocked = checkRateLimit(key, 3, 60);
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.remaining, 0);
    assert.ok(blocked.resetInSec >= 1 && blocked.resetInSec <= 60);
  });

  it('keeps separate counters per key', () => {
    const a = `test-a-${Math.random()}`;
    const b = `test-b-${Math.random()}`;
    checkRateLimit(a, 1, 60);
    assert.equal(checkRateLimit(a, 1, 60).allowed, false);
    assert.equal(checkRateLimit(b, 1, 60).allowed, true);
  });
});
