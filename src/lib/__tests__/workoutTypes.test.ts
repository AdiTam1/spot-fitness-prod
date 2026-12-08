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
  assert2.deepEqual(dedupeWorkoutTypes(['Full Body', 'full  body', 'Full\tBody']), ['Full Body'], 'inner runs of spaces count as one');
});

import {
  catalogFor,
  mergeWorkoutCatalog,
  resolveWorkoutType,
  displayWorkoutLabel,
  isWorkoutTypeSelected,
  legacyWorkoutTypeId,
  MAX_WORKOUT_TYPES,
} from '@/lib/workoutTypes';

const tr = (labels?: string[], catalog?: { id: string; label: string }[]) =>
  ({ activityTargets: { workoutTypes: labels ?? [], ...(catalog ? { workoutTypeCatalog: catalog } : {}) } }) as never;
// LCG with a long period (a short-period fake rng would loop forever once ids collide)
const seqRng = () => { let x = 12345; return () => ((x = (Math.imul(x, 1664525) + 1013904223) >>> 0) / 0x100000000); };

test2('legacy ids: defaults are fixed, others deterministic (pinned vectors)', () => {
  assert2.equal(legacyWorkoutTypeId('אימון כוח A'), 'strength_a');
  assert2.equal(legacyWorkoutTypeId(' FULL body '), 'full_body');
  assert2.equal(legacyWorkoutTypeId('Push (דחיפה)'), legacyWorkoutTypeId('push (דחיפה)'));
  assert2.match(legacyWorkoutTypeId('Yoga'), /^wt_[0-9a-f]{8}$/);
  assert2.equal(legacyWorkoutTypeId('Yoga'), 'wt_be619455'); // vectors cross-checked with an independent Python FNV-1a
  assert2.equal(legacyWorkoutTypeId('פלג גוף עליון'), 'wt_293dde8d');
});

test2('catalogFor: empty/missing -> defaults with fixed ids; legacy labels get stable ids; stored catalog wins', () => {
  assert2.deepEqual(catalogFor(tr()).map((e) => e.id), ['strength_a', 'strength_b', 'full_body']);
  assert2.deepEqual(catalogFor(tr([])).map((e) => e.label), [...DEFAULT_WORKOUT_TYPES]);
  const legacy = catalogFor(tr(['Yoga', 'yoga', 'Full Body']));
  assert2.deepEqual(legacy.map((e) => e.label), ['Yoga', 'Full Body']);
  assert2.equal(legacy[1].id, 'full_body');
  assert2.deepEqual(catalogFor(tr(['x'], [{ id: 'a1', label: 'Stored' }])), [{ id: 'a1', label: 'Stored' }]);
  assert2.deepEqual(catalogFor(tr(['Yoga'], [{ id: '', label: 'bad' } as never])).map((e) => e.label), ['Yoga']);
});

test2('mergeWorkoutCatalog: rename keeps id, label-only keeps id, forged ids are ignored, new gets a fresh id', () => {
  const prev = [{ id: 'wt_aaaaaaaa', label: 'Yoga' }, { id: 'strength_a', label: 'אימון כוח A' }];
  const renamed = mergeWorkoutCatalog(prev, [{ id: 'wt_aaaaaaaa', label: 'Hot Yoga' }, { label: 'אימון כוח A' }], seqRng());
  assert2.deepEqual(renamed, [{ id: 'wt_aaaaaaaa', label: 'Hot Yoga' }, { id: 'strength_a', label: 'אימון כוח A' }]);
  const labelOnly = mergeWorkoutCatalog(prev, [{ label: ' yoga ' }], seqRng());
  assert2.deepEqual(labelOnly, [{ id: 'wt_aaaaaaaa', label: 'yoga' }]);
  const forged = mergeWorkoutCatalog(prev, [{ id: 'evil_id', label: 'New' }], seqRng());
  assert2.notEqual(forged[0].id, 'evil_id');
  assert2.match(forged[0].id, /^wt_[a-z0-9]{8}$/);
});

test2('mergeWorkoutCatalog: duplicates collapse, cap holds, ids never reused after delete, default id not re-attached', () => {
  const dup = mergeWorkoutCatalog([], [{ label: 'Push' }, { label: ' push ' }, { label: '' }], seqRng());
  assert2.equal(dup.length, 1);
  const many = mergeWorkoutCatalog([], Array.from({ length: 30 }, (_, i) => ({ label: `t${i}` })), seqRng());
  assert2.equal(many.length, MAX_WORKOUT_TYPES);
  assert2.equal(new Set(many.map((e) => e.id)).size, MAX_WORKOUT_TYPES);
  // coach renamed strength_a to "Power"; later adds the default label "אימון כוח A" again: must NOT get strength_a back
  const prev = [{ id: 'strength_a', label: 'Power' }];
  const readded = mergeWorkoutCatalog(prev, [{ id: 'strength_a', label: 'Power' }, { label: 'אימון כוח A' }], seqRng());
  assert2.equal(readded[0].id, 'strength_a');
  assert2.notEqual(readded[1].id, 'strength_a');
  // deleted id is not reused by a different label
  const afterDelete = mergeWorkoutCatalog([{ id: 'wt_dead0000', label: 'Old' }], [{ label: 'Fresh' }], seqRng());
  assert2.notEqual(afterDelete[0].id, 'wt_dead0000');
});

test2('resolve / display / selected: rename follows id; deleted type falls back to the stored label; legacy logs match by label', () => {
  const t = tr(['Hot Yoga'], [{ id: 'wt_aaaaaaaa', label: 'Hot Yoga' }]);
  assert2.equal(resolveWorkoutType(t, { label: 'hot yoga' })?.id, 'wt_aaaaaaaa');
  assert2.equal(resolveWorkoutType(t, { id: 'wt_aaaaaaaa' })?.label, 'Hot Yoga');
  assert2.equal(resolveWorkoutType(t, { label: 'Zumba' }), null);
  assert2.equal(displayWorkoutLabel(t, { workoutType: 'Yoga', workoutTypeId: 'wt_aaaaaaaa' }), 'Hot Yoga');
  assert2.equal(displayWorkoutLabel(t, { workoutType: 'Gone', workoutTypeId: 'wt_deleted' }), 'Gone');
  assert2.equal(displayWorkoutLabel(t, { workoutType: 'Legacy' }), 'Legacy');
  assert2.equal(displayWorkoutLabel(t, undefined), undefined);
  const entry = { id: 'wt_aaaaaaaa', label: 'Hot Yoga' };
  assert2.equal(isWorkoutTypeSelected(t, { workoutType: 'Yoga', workoutTypeId: 'wt_aaaaaaaa' }, entry), true);
  assert2.equal(isWorkoutTypeSelected(t, { workoutType: ' hot yoga ' }, entry), true);
  assert2.equal(isWorkoutTypeSelected(t, { workoutType: 'Hot Yoga', workoutTypeId: 'other' }, entry), false);
  assert2.equal(isWorkoutTypeSelected(t, undefined, entry), false);
});
