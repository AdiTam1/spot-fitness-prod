import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { TraineeProfile } from '@/types/nutrition';
import { allowedWorkoutTypes, DEFAULT_WORKOUT_TYPES, matchWorkoutType, WORKOUT_TYPE_SUGGESTIONS } from '../workoutTypes';
import { defaultActivityTargets } from '../activityDefaults';

const t = (workoutTypes?: string[]) => ({ activityTargets: workoutTypes ? { workoutTypes } : undefined }) as unknown as TraineeProfile;

describe('workout types: one source for UI, server and MCP', () => {
  it('uses the coach list, or the default when the list is missing, empty or blank', () => {
    assert.deepEqual(allowedWorkoutTypes(t(['יוגה'])), ['יוגה']);
    for (const none of [t(), t([]), t(['', '  '])]) assert.deepEqual(allowedWorkoutTypes(none), [...DEFAULT_WORKOUT_TYPES]);
  });
  it('matching ignores case and spaces and returns the listed spelling', () => {
    assert.equal(matchWorkoutType(t(['Full Body']), '  full body '), 'Full Body');
    assert.equal(matchWorkoutType(t(['Full Body']), 'Yoga'), null);
  });
  it('the coach quick-add chips contain every default type', () => {
    for (const d of DEFAULT_WORKOUT_TYPES) assert.ok(WORKOUT_TYPE_SUGGESTIONS.includes(d));
    assert.equal(new Set(WORKOUT_TYPE_SUGGESTIONS).size, WORKOUT_TYPE_SUGGESTIONS.length, 'no duplicates');
  });
  it('default activity targets carry the default types and are a fresh copy each time', () => {
    const a = defaultActivityTargets();
    assert.deepEqual(a.workoutTypes, [...DEFAULT_WORKOUT_TYPES]);
    a.workoutTypes.push('x');
    assert.deepEqual(defaultActivityTargets().workoutTypes, [...DEFAULT_WORKOUT_TYPES]);
  });
});

import { dedupeWorkoutTypes } from '@/lib/workoutTypes';
import test2 from 'node:test';
import assert2 from 'node:assert/strict';

test2('dedupeWorkoutTypes ignores case and spaces, keeps first spelling', () => {
  assert2.deepEqual(dedupeWorkoutTypes(['Full Body', ' full body ', 'Push', '', 'push', 'אימון כוח A']), ['Full Body', 'Push', 'אימון כוח A']);
});
