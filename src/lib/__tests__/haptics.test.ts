import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { haptic } from '../haptics';

describe('haptics', () => {
  it('is a safe no-op without a window (SSR / node)', () => {
    assert.doesNotThrow(() => {
      haptic();
      haptic('success');
      haptic('error');
    });
  });
});
