import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { MIN_PASSWORD_LENGTH, PASSWORD_TOO_SHORT_MESSAGE_HE, isPasswordLongEnough } from '../passwordPolicy';
import { generateTemporaryPassword } from '../serverAuth';

describe('passwordPolicy', () => {
  it('requires at least 8 characters after trimming', () => {
    assert.equal(MIN_PASSWORD_LENGTH, 8);
    assert.equal(isPasswordLongEnough('1234567'), false);
    assert.equal(isPasswordLongEnough('12345678'), true);
    assert.equal(isPasswordLongEnough('  1234567  '), false);
    assert.equal(isPasswordLongEnough(''), false);
  });

  it('mentions the real minimum in the user-facing message', () => {
    assert.ok(PASSWORD_TOO_SHORT_MESSAGE_HE.includes(String(MIN_PASSWORD_LENGTH)));
  });

  it('generated temporary passwords satisfy the policy', () => {
    for (let i = 0; i < 50; i++) assert.equal(isPasswordLongEnough(generateTemporaryPassword()), true);
  });
});
