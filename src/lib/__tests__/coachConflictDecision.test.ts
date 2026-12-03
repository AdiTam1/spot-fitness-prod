import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  clearCoachConflictChoicesForTests,
  forgetMemoryOnlyForTests,
  coachConflictKey,
  recentCoachConflictChoice,
  rememberCoachConflictChoice,
} from '../coachConflictDecision';

describe('coach conflict decision memory', () => {
  it('remembers per meal AND coach event, and expires after two minutes', () => {
    clearCoachConflictChoicesForTests();
    const k1 = coachConflictKey('t', '2026-12-01', 'm1', 'c1');
    const k2 = coachConflictKey('t', '2026-12-01', 'm1', 'c2');
    rememberCoachConflictChoice(k1, 'keep_mine', 1_000);
    assert.equal(recentCoachConflictChoice(k1, 1_000 + 119_000), 'keep_mine');
    assert.equal(recentCoachConflictChoice(k2, 1_000), undefined, 'a newer coach edit is a new question');
    assert.equal(recentCoachConflictChoice(k1, 1_000 + 121_000), undefined);
  });
});

describe('remembered answer survives a reload (session storage)', () => {
  it('is restored from session storage within the 2 minutes, never after, and works without storage', () => {
    const store = new Map<string, string>();
    (globalThis as unknown as { window: unknown }).window = {
      sessionStorage: {
        getItem: (k: string) => (store.has(k) ? store.get(k)! : null),
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
      },
    };
    try {
      clearCoachConflictChoicesForTests();
      const key = coachConflictKey('t', '2026-12-01', 'm1', 'c1');
      rememberCoachConflictChoice(key, 'take_theirs', 10_000);
      forgetMemoryOnlyForTests(); // "reload"
      assert.equal(recentCoachConflictChoice(key, 10_000 + 60_000), 'take_theirs');
      forgetMemoryOnlyForTests();
      assert.equal(recentCoachConflictChoice(key, 10_000 + 121_000), undefined, 'expired');
      store.set('spot_conflict_choices_v1', '{not json');
      forgetMemoryOnlyForTests();
      assert.equal(recentCoachConflictChoice(key, 10_000), undefined, 'corrupt storage is ignored');
    } finally {
      delete (globalThis as unknown as { window?: unknown }).window;
    }
    rememberCoachConflictChoice('k-no-storage', 'keep_mine', 1_000);
    assert.equal(recentCoachConflictChoice('k-no-storage', 2_000), 'keep_mine');
  });
});
