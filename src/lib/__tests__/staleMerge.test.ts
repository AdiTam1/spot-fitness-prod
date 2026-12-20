import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyFullSaveBases,
  buildDayBase,
  buildFullSaveBases,
  entrySig,
  mergeCounter,
  mergeDayWithBase,
  mergeKeyedThreeWay,
  sigList,
} from '../staleMerge';
import type { DailyLog, TraineeProfile } from '../../types/nutrition';

const byDate = (e: { date: string }) => e.date;

describe('mergeKeyedThreeWay', () => {
  const w = (date: string, weight: number) => ({ date, weight });
  it('keeps an entry added elsewhere and the one this client added', () => {
    const base = [w('01', 80)];
    const stored = [w('01', 80), w('02', 79)]; // other device weighed on 02
    const incoming = [w('01', 80), w('03', 78)]; // this device weighed on 03 from the stale copy
    assert.deepEqual(mergeKeyedThreeWay(stored, incoming, sigList(base), byDate), [w('01', 80), w('03', 78), w('02', 79)]);
  });
  it('a removal by this client wins, a removal elsewhere of an untouched entry wins too', () => {
    const base = [w('01', 80), w('02', 79)];
    assert.deepEqual(mergeKeyedThreeWay([w('01', 80), w('02', 79)], [w('01', 80)], sigList(base), byDate), [w('01', 80)]);
    assert.deepEqual(mergeKeyedThreeWay([w('01', 80)], [w('01', 80), w('02', 79)], sigList(base), byDate), [w('01', 80)]);
  });
  it('an entry edited elsewhere survives when this client did not touch it; the client\'s own edit wins otherwise', () => {
    const base = [w('01', 80)];
    assert.deepEqual(mergeKeyedThreeWay([w('01', 81)], [w('01', 80)], sigList(base), byDate), [w('01', 81)]);
    assert.deepEqual(mergeKeyedThreeWay([w('01', 81)], [w('01', 82)], sigList(base), byDate), [w('01', 82)]);
  });
  it('no base (older builds): incoming wins as before', () => {
    const incoming = [w('01', 70)];
    assert.equal(mergeKeyedThreeWay([w('01', 80), w('02', 79)], incoming, undefined, byDate), incoming);
  });
  it('signatures ignore key order', () => {
    assert.equal(entrySig({ a: 1, b: 2 }), entrySig({ b: 2, a: 1 }));
    assert.notEqual(entrySig({ a: 1 }), entrySig({ a: 2 }));
  });
});

describe('mergeCounter', () => {
  it('applies the change to the stored value when the stored value moved', () => {
    assert.equal(mergeCounter(5, 4, 3, 0, 50), 6); // other device 3->5, this one 3->4: one cup each
    assert.equal(mergeCounter(3, 4, 3, 0, 50), 4);
    assert.equal(mergeCounter(5, 4, undefined, 0, 50), 4, 'no base: absolute');
    assert.equal(mergeCounter(1, 0, 3, 0, 50), 0, 'clamped');
  });
});

describe('days', () => {
  const day = (meals: string[], water: number, cardio: { id: string; minutes: number }[] = []): DailyLog =>
    ({
      date: '2026-12-20',
      dayType: 'workout',
      waterCups: water,
      waterGoal: 12,
      meals: Object.fromEntries(meals.map((m) => [m, { mealSlotId: m, items: [], updatedAt: '' }])),
      ...(cardio.length ? { cardioLog: { completed: true, sessions: cardio } } : {}),
    }) as unknown as DailyLog;

  it('keeps a meal and cardio session added elsewhere, applies the water change, drops what this client removed', () => {
    const before = day(['breakfast', 'snack'], 2, [{ id: 'c1', minutes: 20 }]);
    const stored = day(['breakfast', 'snack', 'lunch'], 4, [{ id: 'c1', minutes: 20 }, { id: 'c2', minutes: 30 }]);
    const incoming = day(['breakfast'], 3, [{ id: 'c1', minutes: 20 }, { id: 'c3', minutes: 10 }]);
    const merged = mergeDayWithBase(stored, incoming, buildDayBase(before));
    assert.deepEqual(Object.keys(merged.meals).sort(), ['breakfast', 'lunch'], 'lunch kept, snack removed by this client');
    assert.equal(merged.waterCups, 5);
    assert.deepEqual((merged.cardioLog!.sessions as { id: string }[]).map((s) => s.id).sort(), ['c1', 'c2', 'c3']);
  });

  it('builds bases only for what the delta carries, and applies them on the server', () => {
    const prev = {
      id: 't',
      weightHistory: [{ date: '2026-12-01', weight: 80 }],
      favoriteFoodIds: ['a'],
      logs: { '2026-12-20': day(['breakfast'], 2) },
    } as unknown as TraineeProfile;
    const delta = { id: 't', weightHistory: [{ date: '2026-12-01', weight: 80 }, { date: '2026-12-20', weight: 79 }], logs: { '2026-12-20': day(['breakfast'], 3) } };
    const bases = buildFullSaveBases(prev, delta as Partial<TraineeProfile>)!;
    assert.deepEqual(Object.keys(bases.fields || {}), ['weightHistory'], 'favorites not in the delta: no base');
    assert.deepEqual(Object.keys(bases.days || {}), ['2026-12-20']);

    const existing = {
      ...prev,
      weightHistory: [{ date: '2026-12-01', weight: 80 }, { date: '2026-12-18', weight: 79.5 }],
      logs: { '2026-12-20': day(['breakfast', 'dinner'], 4) },
    } as unknown as TraineeProfile;
    const out = applyFullSaveBases(existing, delta as Partial<TraineeProfile>, JSON.parse(JSON.stringify(bases)));
    assert.deepEqual(out.weightHistory!.map((e) => e.date).sort(), ['2026-12-01', '2026-12-18', '2026-12-20']);
    assert.deepEqual(Object.keys(out.logs!['2026-12-20'].meals).sort(), ['breakfast', 'dinner']);
    assert.equal(out.logs!['2026-12-20'].waterCups, 5);
    assert.equal(applyFullSaveBases(existing, delta as Partial<TraineeProfile>, undefined), delta, 'no bases: unchanged input');
  });
});
