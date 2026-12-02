import test from 'node:test';
import assert from 'node:assert/strict';
import { adoptServerMealState } from '@/lib/mealHistory';
import type { LoggedFoodItem } from '@/types/nutrition';

const item = (id: string, kcal = 100): LoggedFoodItem =>
  ({
    id,
    name: id,
    grams: 100,
    quantity: 1,
    macros: { calories: kcal, protein: 1, carbs: 1, fat: 1 },
  }) as unknown as LoggedFoodItem;

test('adoptServerMealState replaces the draft with the server items (never merges)', () => {
  const server = { items: [item('a1'), item('a2')], mealTime: '08:30' };
  const adopted = adoptServerMealState(server, '07:00');
  assert.deepEqual(
    adopted.items.map((i) => i.id),
    ['a1', 'a2']
  );
  assert.equal(adopted.mealTime, '08:30');
  assert.notEqual(adopted.items, server.items, 'must be a fresh array for React state');
});

test('adoptServerMealState falls back to the slot time hint and tolerates a missing meal', () => {
  assert.equal(adoptServerMealState({ items: [], mealTime: undefined }, '07:00').mealTime, '07:00');
  assert.deepEqual(adoptServerMealState(undefined, '').items, []);
  assert.deepEqual(adoptServerMealState(null, '12:00'), { items: [], mealTime: '12:00' });
});

import { buildReportHtml } from '@/lib/mealExportHtml';
import { buildMealExportChunk } from '@/lib/mealExport';

const evil = '<img src=x onerror=alert(1)>';
const reportBase = {
  trainee: { anonymized: false, ref: 'T1', name: 'n' },
  days: [],
  weighIns: [],
  measurements: [],
  fieldNotes: { micronutrients: '' },
  timeDisclaimer: '',
  range: { from: '2026-12-01', to: '2026-12-02' },
} as never;

test('HTML report escapes trainee-controlled check-in and weigh-in values', () => {
  const html = buildReportHtml({
    ...(reportBase as object),
    weeklyCheckIns: [{ date: `2026-12-01${evil}`, weightKg: 80, energy: evil, hunger: evil, sleep: evil }],
    weighIns: [{ date: `2026-12-01${evil}`, weightKg: 80 }],
  } as never);
  assert.ok(!html.includes(evil), 'raw payload must not appear');
  assert.ok(html.includes('&lt;img'));
});

test('HTML report still prints normal check-ins unchanged', () => {
  const html = buildReportHtml({
    ...(reportBase as object),
    weeklyCheckIns: [{ date: '2026-12-01', weightKg: 80, energy: 4, hunger: 3, sleep: 5, note: 'ok' }],
  } as never);
  assert.ok(html.includes('01/12/2026'));
  assert.ok(html.includes('4/5') && html.includes('3/5') && html.includes('5/5'));
});

test('export chunk coerces check-in ratings to numbers', () => {
  const chunk = buildMealExportChunk(
    {
      id: 'tr-1',
      name: 'x',
      logs: {},
      weightHistory: [],
      weeklyCheckIns: [{ id: 'c', date: '2026-12-01', weightKg: 80, energyLevel: evil, hungerLevel: 3, sleepQuality: 4 }],
    } as never,
    '2026-12-01',
    '2026-12-02',
    { mode: 'admin', anonymize: false, includeAi: false } as never
  );
  assert.equal(chunk.weeklyCheckIns?.[0].energy, 0);
  assert.equal(chunk.weeklyCheckIns?.[0].hunger, 3);
});

test('export keeps numeric-string ratings and the report shows a missing check-in weight as a dash', () => {
  const chunk = buildMealExportChunk(
    {
      id: 'tr-1',
      name: 'x',
      logs: {},
      weightHistory: [],
      weeklyCheckIns: [{ id: 'c', date: '2026-12-01', energyLevel: '4', hungerLevel: 3, sleepQuality: 4 }],
    } as never,
    '2026-12-01',
    '2026-12-02',
    { mode: 'admin', anonymize: false, includeAi: false } as never
  );
  assert.equal(chunk.weeklyCheckIns?.[0].energy, 4);
  assert.equal(chunk.weeklyCheckIns?.[0].weightKg, 0);
  const html = buildReportHtml({
    ...(reportBase as object),
    weeklyCheckIns: [{ date: '2026-12-01', weightKg: 0, energy: 4, hunger: 3, sleep: 4 }],
  } as never);
  assert.ok(html.includes('<td class="n">—</td><td class="n">4/5</td>'));
});

import { appendMealHistoryEntry, applyCoachDiffToMeal, doesMealMatchHistorySnapshot } from '@/lib/mealHistory';
import type { LoggedMealEntry, MealHistoryEntry } from '@/types/nutrition';

const meal = (items: LoggedFoodItem[], mealTime?: string): LoggedMealEntry =>
  ({ mealSlotId: 'm1', items, mealTime, updatedAt: '' }) as unknown as LoggedMealEntry;
const actor = { actorId: 'u', actorName: 'U', actorRole: 'trainee' as const };

test('N1: a caller that does not pass nextMealTime never reports a time change', () => {
  const prev = meal([item('a')], '08:30');
  const added = appendMealHistoryEntry(prev, [item('a'), item('b')], { kind: 'ai_analyze', ...actor });
  assert.equal(added.entry?.summary, 'נוספו 1');
  const noop = appendMealHistoryEntry(prev, prev.items, { kind: 'manual_edit', ...actor });
  assert.equal(noop.entry, null);
});

test('N1/N4: an explicit time change is detected, including clearing the time, and is snapshotted', () => {
  const prev = meal([item('a')], '08:30');
  const changed = appendMealHistoryEntry(prev, prev.items, {
    kind: 'manual_edit', ...actor, prevMealTime: '08:30', nextMealTime: '09:00',
  });
  assert.ok(changed.entry?.summary.includes('09:00'));
  assert.equal(changed.entry?.mealTimeSnapshot, '09:00');

  const cleared = appendMealHistoryEntry(prev, prev.items, {
    kind: 'manual_edit', ...actor, prevMealTime: '08:30', nextMealTime: undefined,
  });
  assert.ok(cleared.entry, 'clearing a set time is a change');
  assert.equal(cleared.entry?.mealTimeSnapshot, '', 'cleared time is stored as "" (undefined is dropped by JSON)');
});

test('N4: snapshots from before time tracking do not force the rollback button on', () => {
  const live = meal([item('a')], '08:30');
  const legacy = { itemsSnapshot: [item('a')] } as unknown as MealHistoryEntry;
  assert.equal(doesMealMatchHistorySnapshot(live, legacy), true);
  const recorded = { itemsSnapshot: [item('a')], mealTimeSnapshot: '' } as unknown as MealHistoryEntry;
  assert.equal(doesMealMatchHistorySnapshot(live, recorded), false);
});

test('N2: a coach rollback keeps the rollback event instead of replacing it', () => {
  const current = meal([item('b1'), item('b2')], '08:30');
  const restoredItems = [item('a1')];
  const rb = appendMealHistoryEntry(current, restoredItems, {
    kind: 'rollback_snapshot', actorId: 'c1', actorName: 'Coach', actorRole: 'coach',
    summary: 'ROLLBACK', prevMealTime: '08:30', nextMealTime: '08:30',
  });
  const updated = { ...current, items: restoredItems, history: rb.history };

  const kept = applyCoachDiffToMeal({ prevMeal: current, nextMeal: updated, coachId: 'c1', coachName: 'Coach', presetHistory: rb.history });
  assert.equal(kept.meal.history?.length, 1);
  assert.equal(kept.meal.history?.[0].kind, 'rollback_snapshot');
  assert.equal(kept.meal.coachEditState?.summaryText, 'ROLLBACK');
  assert.ok((kept.meal.pendingCoachDeletedItems || []).every((n) => n.historyEventId === kept.meal.history![0].id));
  assert.equal(kept.meal.pendingCoachDeletedItems?.length, 2, 'removed items stay restorable from the rollback event');

  // the default path (no presetHistory) is unchanged: a coach_edit event is appended
  const normal = applyCoachDiffToMeal({ prevMeal: current, nextMeal: { ...current, items: restoredItems }, coachId: 'c1', coachName: 'Coach' });
  assert.equal(normal.meal.history?.[0].kind, 'coach_edit');
});

import { sumMacros } from '@/data/israeliFoodCatalog';

test('Q1: sumMacros rounds once at the end (no drift with fractional values)', () => {
  const tenths = Array.from({ length: 10 }, () => ({ calories: 10.4, protein: 1.04, carbs: 0, fat: 0 }));
  const r = sumMacros(tenths);
  assert.equal(r.calories, 104);
  assert.equal(r.protein, 10.4);
  const thirty = Array.from({ length: 30 }, () => ({ calories: 33.4, protein: 3.04, carbs: 0, fat: 0 }));
  assert.equal(sumMacros(thirty).calories, 1002);
});

test('Q1: sumMacros keeps integer/one-decimal inputs exact, handles empty and malformed items', () => {
  assert.deepEqual(sumMacros([]), { calories: 0, protein: 0, carbs: 0, fat: 0 });
  const r = sumMacros([
    { calories: 100, protein: 0.1, carbs: 0.2, fat: 0.3 },
    { calories: 50, protein: 0.2, carbs: 0.1, fat: 0.4 },
  ]);
  assert.deepEqual(r, { calories: 150, protein: 0.3, carbs: 0.3, fat: 0.7 });
  const bad = sumMacros([{ calories: undefined, protein: 5, carbs: 0, fat: 0 } as never]);
  assert.equal(bad.calories, 0);
  assert.equal(bad.protein, 5);
});

test('N10: a coach AI event is kept and the trainee-facing summary stays the coach edit text', () => {
  const current = meal([item('a1')], '08:30');
  const nextItems = [item('a1'), item('a2')];
  const ai = appendMealHistoryEntry(current, nextItems, {
    kind: 'coach_ai', actorId: 'c1', actorName: 'Coach', actorRole: 'coach',
  });
  const updated = { ...current, items: nextItems, history: ai.history };
  const out = applyCoachDiffToMeal({
    prevMeal: current, nextMeal: updated, coachId: 'c1', coachName: 'Coach',
    presetHistory: ai.history, summaryText: 'המאמן Coach ערך את הארוחה',
  });
  assert.equal(out.meal.history?.length, 1);
  assert.equal(out.meal.history?.[0].kind, 'coach_ai');
  assert.equal(out.meal.coachEditState?.summaryText, 'המאמן Coach ערך את הארוחה');
  assert.equal(out.changed, true);
});

import { computeMealItemChanges, mergeMealPhotoStore, computeShortPhotoHash } from '@/lib/mealHistory';

test('N6: legacy items without name/macros do not throw in the diff', () => {
  const bad = { id: 'x', grams: 10 } as unknown as LoggedFoodItem;
  const bad2 = { id: 'x', grams: 10, name: 'a', unitLabel: 'u' } as unknown as LoggedFoodItem;
  assert.doesNotThrow(() => computeMealItemChanges([bad], [bad2]));
  assert.doesNotThrow(() => computeMealItemChanges([bad], [{ ...bad2, macros: undefined } as never]));
  const changes = computeMealItemChanges([bad], [{ ...bad2, macros: { calories: 1, protein: 2, carbs: 3, fat: 4 } } as never]);
  assert.equal(changes[0].changeKind, 'updated');
});

test('N8: two different photos with the same short hash are both stored', () => {
  const a = 'data:image/jpeg;base64,' + 'A'.repeat(600);
  // same length and same sampled characters (every `step`-th) but different content
  const step = Math.max(1, Math.floor(a.length / 256));
  const chars = a.split('');
  for (let i = 1; i < chars.length; i++) if (i % step !== 0) chars[i] = 'B';
  const b = chars.join('');
  assert.notEqual(a, b);
  assert.equal(computeShortPhotoHash(a), computeShortPhotoHash(b), 'precondition: they collide');
  const first = mergeMealPhotoStore(undefined, [{ dataUrl: a }]);
  const second = mergeMealPhotoStore(first.photoStore, [{ dataUrl: b }]);
  assert.equal(Object.keys(second.photoStore).length, 2);
  assert.equal(second.photoStore[second.metas[0].hash], b);
  assert.notEqual(second.metas[0].hash, first.metas[0].hash);
  // the same photo again keeps its key (no duplicate)
  const again = mergeMealPhotoStore(second.photoStore, [{ dataUrl: a }]);
  assert.equal(again.metas[0].hash, first.metas[0].hash);
  assert.equal(Object.keys(again.photoStore).length, 2);
});

import { pickHistoryPhotoUrl } from '@/lib/mealHistory';

test('N5: an old event never falls back to the meal\'s current photo at the same index', () => {
  const base = { hash: 'h1', idx: 0, photoStore: {} as Record<string, string>, mealPhotoUrls: ['current.jpg'] };
  assert.equal(pickHistoryPhotoUrl({ ...base, isLatestPhotoEvent: false }), undefined);
  assert.equal(pickHistoryPhotoUrl({ ...base, isLatestPhotoEvent: true }), 'current.jpg');
  assert.equal(pickHistoryPhotoUrl({ ...base, photoStore: { h1: 'stored.jpg' }, isLatestPhotoEvent: false }), 'stored.jpg');
  assert.equal(pickHistoryPhotoUrl({ ...base, retryDataUrl: 'retry.jpg', isLatestPhotoEvent: false }), 'retry.jpg');
});

import { isStaleAgainstCoachEdit, knownCoachEventIdForSave, newestNonTraineeEventId } from '@/lib/mealHistoryMerge';

const hev = (id: string, actorRole: 'trainee' | 'coach' | 'admin'): MealHistoryEntry =>
  ({ id, timestamp: '2026-12-01T10:00:00Z', kind: 'manual_edit', actorRole, actorId: 'x', actorName: 'x', summary: '', timeLabel: '' }) as unknown as MealHistoryEntry;

test('P5 helpers: newest non-trainee event, known id for a save, staleness', () => {
  const history = [hev('t3', 'trainee'), hev('c2', 'coach'), hev('t1', 'trainee'), hev('a1', 'admin')];
  assert.equal(newestNonTraineeEventId(history), 'c2');
  assert.equal(newestNonTraineeEventId([hev('t', 'trainee')]), '');
  assert.equal(newestNonTraineeEventId(undefined), '');
  assert.equal(knownCoachEventIdForSave({ history }), 'c2');
  assert.equal(knownCoachEventIdForSave({ history: [] }), '');
  assert.equal(knownCoachEventIdForSave({}), undefined, 'no history loaded: no check');
  assert.equal(isStaleAgainstCoachEdit(history, 'c2'), false);
  assert.equal(isStaleAgainstCoachEdit(history, ''), true);
  assert.equal(isStaleAgainstCoachEdit(history, 'older'), true);
  assert.equal(isStaleAgainstCoachEdit(history, undefined), false, 'legacy client');
  assert.equal(isStaleAgainstCoachEdit([hev('t', 'trainee')], ''), false, 'no coach event on the server');
});

test('P5: the 45-event cap never causes a false conflict; an unseen newer coach event still does', () => {
  const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 10, min)).toISOString();
  const withTs = (e: MealHistoryEntry, min: number) => ({ ...e, timestamp: at(min) }) as MealHistoryEntry;
  const server = [withTs(hev('t-new', 'trainee'), 50), withTs(hev('c-old', 'coach'), 5)];
  // client list was capped: it holds only events newer than the coach event
  const capped = Array.from({ length: 45 }, (_, i) => withTs(hev(`t${i}`, 'trainee'), 10 + i));
  assert.equal(isStaleAgainstCoachEdit(server, '', capped), false, 'coach event is older than everything the client holds');
  // a SHORT client list that lacks an older coach event never saw it (nothing was trimmed)
  assert.equal(isStaleAgainstCoachEdit(server, '', [withTs(hev('t-new', 'trainee'), 50)]), true);
  // the coach event is newer than the client's oldest event and absent from its list: really unseen
  const server2 = [withTs(hev('c-new', 'coach'), 30), withTs(hev('t0', 'trainee'), 10)];
  assert.equal(isStaleAgainstCoachEdit(server2, '', [withTs(hev('t0', 'trainee'), 10)]), true);
  // the client has it in its list (even if not first)
  assert.equal(isStaleAgainstCoachEdit(server2, 'other', [withTs(hev('c-new', 'coach'), 30)]), false);
  // empty client history + a coach event on the server = unseen
  assert.equal(isStaleAgainstCoachEdit(server2, '', []), true);
});

test('P5: the newest coach event is chosen by timestamp, not by array position', () => {
  const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 10, min)).toISOString();
  const mk = (id: string, min: number) => ({ ...hev(id, 'coach'), timestamp: at(min) }) as MealHistoryEntry;
  assert.equal(newestNonTraineeEventId([mk('older-first', 5), mk('newest', 30), mk('mid', 20)]), 'newest');
  assert.equal(newestNonTraineeEventId([{ ...hev('no-ts', 'coach'), timestamp: '' } as MealHistoryEntry, mk('dated', 1)]), 'dated');
});

import { conflictBasesForSave, knownTraineeEventIdForSave, sanitizeTraineeClientHistory as sanitizeHist } from '@/lib/mealHistoryMerge';

test('P5 (review): a meal copy without history never claims "seen nothing"', () => {
  const at = (min: number) => new Date(Date.UTC(2026, 11, 1, 10, min)).toISOString();
  const withEvents = {
    history: [
      { ...hev('t2', 'trainee'), timestamp: at(20) },
      { ...hev('c1', 'coach'), timestamp: at(10) },
      { ...hev('t1', 'trainee'), timestamp: at(5) },
    ] as MealHistoryEntry[],
  };
  assert.deepEqual(conflictBasesForSave('trainee', withEvents, 'me'), [{ field: 'baseCoachEventId', id: 'c1' }]);
  assert.deepEqual(conflictBasesForSave('coach', withEvents, 'me').find((x) => x.field === 'baseTraineeEventId'), {
    field: 'baseTraineeEventId',
    id: 't2',
  });
  assert.deepEqual(conflictBasesForSave('admin', withEvents, 'me').find((x) => x.field === 'baseTraineeEventId'), {
    field: 'baseTraineeEventId',
    id: 't2',
  });
  assert.deepEqual(conflictBasesForSave('coach', {}, 'me'), [], 'slim roster copy: no check');
  assert.ok(
    conflictBasesForSave('coach', undefined, 'me').every((x) => x.id === ''),
    'empty slot: every marker is empty'
  );
  assert.deepEqual(conflictBasesForSave('trainee', { history: [] }, ''), [{ field: 'baseCoachEventId', id: '' }]);
});

test('P5 (review): failed AI attempts never count as someone else\'s edit; clock tolerance is 10 minutes', () => {
  const failed = { ...hev('f1', 'coach'), kind: 'ai_failed' } as MealHistoryEntry;
  assert.equal(newestNonTraineeEventId([failed]), '');
  assert.equal(isStaleAgainstCoachEdit([failed], '', []), false);
  const traineeFailed = { ...hev('f2', 'trainee'), kind: 'ai_failed' } as MealHistoryEntry;
  assert.equal(knownTraineeEventIdForSave({ history: [traineeFailed] }), '');
  const now = Date.now();
  const mk = (id: string, delta: number) =>
    ({ ...hev(id, 'trainee'), kind: 'manual_edit', timestamp: new Date(now + delta).toISOString() }) as MealHistoryEntry;
  const clean = sanitizeHist([mk('ok', 5 * 60_000), mk('too-far', 30 * 60_000)], [], { id: 'u', name: 'U' })!;
  assert.deepEqual(clean.map((e) => e.id), ['ok']);
});

test('P5 (review): a coach save that changes nothing keeps the trainee\'s newest stored events', () => {
  const stored = [{ ...hev('t-new', 'trainee'), timestamp: '2026-12-01T12:00:00Z' }, { ...hev('t-old', 'trainee'), timestamp: '2026-12-01T10:00:00Z' }] as MealHistoryEntry[];
  const stale = [{ ...hev('t-old', 'trainee'), timestamp: '2026-12-01T10:00:00Z' }] as MealHistoryEntry[];
  const prev = { ...meal([item('a')], '08:30'), history: stored };
  const out = applyCoachDiffToMeal({ prevMeal: prev, nextMeal: { ...prev, history: stale }, coachId: 'c', coachName: 'C' });
  assert.equal(out.changed, false);
  assert.deepEqual(out.meal.history?.map((e) => e.id), ['t-new', 't-old']);
});
