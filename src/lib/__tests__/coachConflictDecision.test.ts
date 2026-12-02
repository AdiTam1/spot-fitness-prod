import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  clearCoachConflictChoicesForTests,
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
