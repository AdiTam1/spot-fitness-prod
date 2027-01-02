import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { LoggedMealEntry, MealHistoryEntry } from '@/types/nutrition';
import { clearMealHistoryCache, mealHistoryCacheKey, needsFullMealHistory, putFullMealHistory, withFullMealHistory } from '@/lib/mealHistoryCache';
import { historyDayTitle, historyTime, israelDayKey } from '@/lib/historyTime';
import { decideStaleMeal } from '@/lib/staleLogsGuard';
import { mealRollbackResult } from '@/lib/mealHistoryMerge';
import { liteMealHistory } from '@/lib/mealHistoryLite';
import { appendMealHistoryEntry, doesMealMatchHistorySnapshot, historySummaryText, splitVersionItems } from '@/lib/mealHistory';

const ev = (id: string, minute: number, extra: Partial<MealHistoryEntry> = {}): MealHistoryEntry => ({
  id,
  timestamp: new Date(Date.UTC(2026, 11, 1, 10, minute)).toISOString(),
  timeLabel: '',
  kind: 'manual_edit',
  actorId: 't',
  actorName: 'T',
  actorRole: 'trainee',
  summary: '',
  ...extra,
});
const lite = (e: MealHistoryEntry): MealHistoryEntry => ({ ...e, lite: true });
const food = (id: string) => ({ id, name: id, grams: 100, quantity: 1, unitLabel: 'g', macros: { calories: 10, protein: 0, carbs: 0, fat: 0 } }) as never;

describe('full history cache: a download only for what is missing', () => {
  const key = mealHistoryCacheKey('t', '2026-12-01', 'm');
  beforeEach(clearMealHistoryCache);

  it('asks once for a lite history, and not again after a sync or for events made on this device', () => {
    const a = ev('a', 1);
    assert.equal(needsFullMealHistory(key, [a]), false, 'own events are full');
    assert.equal(needsFullMealHistory(key, [lite(a)]), true);
    putFullMealHistory(key, [a], [lite(a)]);
    assert.equal(needsFullMealHistory(key, [lite(a)]), false);
    assert.equal(needsFullMealHistory(key, [ev('own', 3), lite(a)]), false);
    assert.equal(needsFullMealHistory(key, [lite(ev('new', 2)), lite(a)]), true, 'a new event from elsewhere');
    assert.equal(withFullMealHistory(key, [lite(ev('new', 2)), lite(a)])!.map((e) => `${e.id}${e.lite ? '*' : ''}`).join(), 'new*,a');
  });

  it('an event the server no longer has is not asked for again and again', () => {
    const seen = [lite(ev('b', 2)), lite(ev('gone', 1))];
    putFullMealHistory(key, [ev('b', 2)], seen);
    assert.equal(needsFullMealHistory(key, seen), false);
    assert.equal(needsFullMealHistory(key, [lite(ev('c', 3)), ...seen]), true);
  });

  it('keeps 30 meals and is empty after logout', () => {
    for (let i = 0; i < 31; i++) putFullMealHistory(`k${i}`, [ev('a', 1)]);
    assert.equal(needsFullMealHistory('k0', [lite(ev('a', 1))]), true);
    assert.equal(needsFullMealHistory('k30', [lite(ev('a', 1))]), false);
    clearMealHistoryCache();
    assert.equal(needsFullMealHistory('k30', [lite(ev('a', 1))]), true);
  });
});

describe('history times and days (Israel)', () => {
  it('reads the exact time, not the stored label (old events have a UTC label)', () => {
    assert.equal(historyTime({ timestamp: '2026-12-31T22:30:00.000Z', timeLabel: '22:30' }), '00:30');
    assert.equal(historyTime({ timestamp: '2026-07-01T09:00:00.000Z', timeLabel: '09:00' }), '12:00');
    assert.equal(historyTime({ timestamp: 'broken', timeLabel: '08:15' }), '08:15');
  });
  it('names the days', () => {
    const now = '2026-12-31T22:30:00.000Z'; // already 1.1 in Israel
    assert.equal(israelDayKey(now), '2027-01-01');
    assert.equal(historyDayTitle('2027-01-01', now), 'היום');
    assert.equal(historyDayTitle('2026-12-31', now), 'אתמול');
    assert.match(historyDayTitle('2026-12-30', now), /30\.12\.2026/);
  });
});

describe('V6: the version set aside in a conflict is not "what the client last saw"', () => {
  const mine = [food('mine')];
  const coach = [food('coach')];
  const known = [
    ev('ov', 2, { kind: 'conflict_override', itemsSnapshot: [food('other')], mealTimeSnapshot: '' }),
    ev('m', 1, { itemsSnapshot: mine, mealTimeSnapshot: '' }),
  ];
  const stored = { mealSlotId: 'm', updatedAt: '', items: coach, history: [ev('c', 9, { kind: 'coach_edit', actorRole: 'coach', itemsSnapshot: coach }), ...known] } as LoggedMealEntry;
  for (const [name, history] of [['full', known], ['lite', liteMealHistory(known)!]] as const) {
    it(`${name} history: an untouched meal keeps the newer coach edit, an edited one is accepted with a snapshot`, () => {
      const client = { mealSlotId: 'm', updatedAt: '', items: mine, history } as LoggedMealEntry;
      assert.equal(decideStaleMeal(stored, client), 'keep_stored');
      assert.equal(decideStaleMeal(stored, { ...client, items: [food('edited')] }), 'accept_and_snapshot');
    });
  }
});

describe('"החזר למצב זה" is offered when only photos or the description differ', () => {
  const items = [food('a')];
  const meal = { mealSlotId: 'm', updatedAt: '', items, photoDataUrls: ['/p1'], photoStore: { k1: '/p1', k2: '/p2' }, photoNote: 'x' } as LoggedMealEntry;
  const at = (extra: Partial<MealHistoryEntry>) => doesMealMatchHistorySnapshot(meal, ev('e', 1, { itemsSnapshot: items, mealTimeSnapshot: '', ...extra }));
  it('compares what was recorded', () => {
    assert.equal(at({ photosSnapshot: ['k1'], photoNoteSnapshot: 'x' }), true);
    assert.equal(at({ photosSnapshot: ['k1', 'k2'], photoNoteSnapshot: 'x' }), false);
    assert.equal(at({ photosSnapshot: ['k1'], photoNoteSnapshot: '' }), false);
    assert.equal(at({}), true, 'an old event: unknown, so not a difference');
  });
});

describe('undo of a rollback', () => {
  const head = ev('rb', 9, { kind: 'rollback_snapshot', itemsSnapshot: [] });
  it('points at the version right under the rollback, not at an event that holds another version', () => {
    const older = [ev('fail', 8, { kind: 'ai_failed' }), ev('cd', 7, { kind: 'conflict_discard', itemsSnapshot: [] }), ev('was', 6, { itemsSnapshot: [] }), ev('x', 1, { itemsSnapshot: [] })];
    assert.deepEqual(mealRollbackResult([head, ...older]), { rollback: { id: 'rb', undoEntryId: 'was' } });
    assert.deepEqual(mealRollbackResult([head]), {});
    assert.deepEqual(mealRollbackResult(older), {});
  });
});

describe('meal time in the history line', () => {
  const save = (prev: string | undefined, next: string | undefined, items = [food('a')]) =>
    appendMealHistoryEntry({ mealSlotId: 'm', updatedAt: '', items: [food('a')], mealTime: prev } as LoggedMealEntry, items, {
      kind: 'manual_edit', actorId: 't', actorName: 'T', actorRole: 'trainee', nextMealTime: next,
    }).entry?.summary;
  it('says only a real change, in words', () => {
    assert.equal(save(undefined, '08:00', [food('a'), food('b')]), 'נוספו 1', 'the default time of the first save is no change');
    assert.equal(save('08:00', '09:30', [food('a'), food('b')]), 'נוספו 1 · השעה שונתה מ-08:00 ל-09:30');
    assert.equal(save('08:00', undefined), 'השעה חזרה לברירת המחדל');
    assert.equal(save(undefined, '09:30'), 'נקבעה שעת הארוחה: 09:30');
  });
  it('old events lose the arrow when shown', () => {
    assert.equal(historySummaryText({ summary: 'נוספו 2 · שעה ← 12:30' }), 'נוספו 2');
    assert.equal(historySummaryText({ summary: 'שעה ← 12:30' }), 'נקבעה שעת הארוחה: 12:30');
    assert.equal(historySummaryText({ summary: 'שעה ← ברירת מחדל' }), 'השעה חזרה לברירת המחדל');
    assert.equal(historySummaryText({ summary: 'הוסרה תמונה · התיאור השתנה' }), 'הוסרה תמונה · התיאור השתנה');
  });
});

describe('splitVersionItems: what the change lines do not show', () => {
  const [a, b, c] = [food('a'), food('b'), food('c')];
  const older = ev('o', 1, { itemsSnapshot: [a, b] });
  const ids = (x: ReturnType<typeof splitVersionItems>) => [x.unchanged.map((i) => i.id).join(), x.other.map((i) => i.id).join()];
  it('hides only items that are really the same', () => {
    const added = { itemId: 'c', name: 'c', changeKind: 'added' as const, summary: '' };
    assert.deepEqual(ids(splitVersionItems(ev('n', 2, { itemsSnapshot: [a, b, c], itemChanges: [added] }), older)), ['a,b', '']);
    assert.deepEqual(ids(splitVersionItems(ev('n', 2, { itemsSnapshot: [a, b], kind: 'details_edit' }), older)), ['a,b', '']);
    const other = { ...(b as object), grams: 300 } as never;
    assert.deepEqual(ids(splitVersionItems(ev('n', 2, { itemsSnapshot: [a, other] }), older)), ['a', 'b'], 'differs but no line says so: stays visible');
  });
  it('nothing to compare with: everything is visible', () => {
    assert.deepEqual(ids(splitVersionItems(ev('n', 2, { itemsSnapshot: [a, b], kind: 'baseline' }), older)), ['', 'a,b']);
    assert.deepEqual(ids(splitVersionItems(ev('n', 2, { itemsSnapshot: [a, b], kind: 'conflict_discard' }), undefined)), ['', 'a,b']);
    assert.deepEqual(ids(splitVersionItems(ev('n', 2, { itemsSnapshot: [a, b] }), undefined)), ['', 'a,b']);
  });
});
