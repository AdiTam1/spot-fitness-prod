import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { appendMealHistoryEntry, applyCoachDiffToMeal, computeMealItemChanges } from '@/lib/mealHistory';
import { groupItemsAsCompositeDish } from '@/lib/compositeDishes';
import type { LoggedFoodItem, LoggedMealEntry } from '@/types/nutrition';

const it0 = (id: string, name: string, kcal: number): LoggedFoodItem => ({
  id, name, grams: 50, quantity: 1, unitLabel: 'גרם', source: 'manual', macros: { calories: kcal, protein: 1, carbs: 1, fat: 1 },
});
const challah = it0('a', 'חלה', 150);
const ketchup = it0('b', 'קטשופ', 20);
const cheese = it0('c', 'גבינה', 100);
const egg = it0('d', 'ביצה', 80);
const toast = groupItemsAsCompositeDish([challah, ketchup, cheese], 'טוסט');
const meal = (items: LoggedFoodItem[]): LoggedMealEntry => ({ mealSlotId: 'b', items, updatedAt: '' });

describe('grouping is a move, not a delete (spec A3)', () => {
  it('items grouped into a dish are recorded as moved, with no removedItem', () => {
    const changes = computeMealItemChanges([challah, ketchup, cheese, egg], [toast, egg]);
    const moved = changes.filter((c) => c.movedIntoItemId);
    assert.deepEqual(moved.map((c) => c.itemId).sort(), ['a', 'b', 'c']);
    assert.ok(moved.every((c) => c.changeKind === 'removed' && !c.removedItem && c.movedIntoItemId === toast.id && c.movedIntoName === 'טוסט'));
    assert.match(moved[0].summary, /הועבר למנה "טוסט"/);
    assert.equal(changes.filter((c) => c.changeKind === 'added').length, 1, 'the dish itself is added');
  });

  it('a real delete in the same edit is still a delete', () => {
    const changes = computeMealItemChanges([challah, ketchup, cheese, egg], [toast]);
    const del = changes.find((c) => c.itemId === 'd')!;
    assert.equal(del.movedIntoItemId, undefined);
    assert.equal(del.removedItem?.id, 'd');
  });

  it('a component id that was already inside a dish before is not taken as a move', () => {
    // a stray top-level item that happens to share an id with an existing component (old data)
    const stray = { ...it0('a', 'חלה ישנה', 10) };
    const changes = computeMealItemChanges([toast, stray], [toast]);
    assert.equal(changes.find((c) => c.itemId === 'a')!.removedItem?.name, 'חלה ישנה');
  });

  it('the auto summary says "grouped" instead of "removed 3, added 1"', () => {
    const { entry } = appendMealHistoryEntry(meal([challah, ketchup, cheese]), [toast], {
      kind: 'manual_edit', actorId: 't', actorName: 'T', actorRole: 'trainee',
    });
    assert.equal(entry!.summary, 'אוחדו 3 למנה "טוסט"');
  });

  it('a coach who groups items leaves no "deleted by coach" notices', () => {
    const res = applyCoachDiffToMeal({
      prevMeal: meal([challah, ketchup, cheese, egg]),
      nextMeal: meal([toast]),
      coachId: 'c1', coachName: 'Coach', nowIso: '2026-12-20T10:00:00.000Z',
    });
    assert.deepEqual((res.meal.pendingCoachDeletedItems || []).map((n) => n.item.id), ['d'], 'only the egg was deleted');
    assert.equal(res.removedCount, 1);
  });
});
