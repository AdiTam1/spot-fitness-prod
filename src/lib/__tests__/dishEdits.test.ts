import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  addItemsToDish,
  extractComponentFromDish,
  groupItemsAsCompositeDish,
  groupSelectedInMeal,
  regroupReleasedDish,
  removeComponentFromDish,
  ungroupDishInMeal,
} from '@/lib/compositeDishes';
import { buildPotPlateFromPreset } from '@/lib/savedMealLog';
import { appendMealHistoryEntry, applyCoachDiffToMeal, computeMealItemChanges } from '@/lib/mealHistory';
import type { LoggedFoodItem, LoggedMealEntry } from '@/types/nutrition';

const it0 = (id: string, name: string, kcal: number, extra: Partial<LoggedFoodItem> = {}): LoggedFoodItem => ({
  id, name, grams: 50, quantity: 1, unitLabel: 'גרם', source: 'manual', macros: { calories: kcal, protein: 1, carbs: 1, fat: 1 }, ...extra,
});
const a = it0('a', 'חלה', 150);
const b = it0('b', 'קטשופ', 20);
const c = it0('c', 'גבינה', 100);
const egg = it0('d', 'ביצה', 80);
const meal = (items: LoggedFoodItem[]): LoggedMealEntry => ({ mealSlotId: 'm', items, updatedAt: '' });
const pot = buildPotPlateFromPreset(
  { id: 'p', title: 'סיר', items: [it0('raw', 'בשר', 2000, { grams: 1000 })], recipeYieldGrams: 1000 },
  200
)!;

describe('groupSelectedInMeal', () => {
  it('keeps meal order and position, reports flattened dishes, refuses bad ids', () => {
    const r = groupSelectedInMeal([egg, b, a, c], ['c', 'a', 'b'], 'טוסט');
    assert.ok(r.ok);
    assert.deepEqual(r.items.map((i) => i.name), ['ביצה', 'טוסט']);
    assert.deepEqual(r.dish.components!.map((x) => x.id), ['b', 'a', 'c']);
    assert.equal(r.dish.macros.calories, 270);
    assert.deepEqual(r.flattened, []);
    const toast = r.dish;
    const r2 = groupSelectedInMeal([toast, egg], [toast.id, 'd'], 'בוקר');
    assert.ok(r2.ok);
    assert.deepEqual(r2.flattened, ['טוסט']);
    assert.equal(r2.dish.components!.length, 4);
    assert.deepEqual(groupSelectedInMeal([a, b], ['a'], 'x'), { ok: false, error: 'TOO_FEW' });
    assert.deepEqual(groupSelectedInMeal([a, b], ['a', 'a'], 'x'), { ok: false, error: 'DUPLICATE' });
    assert.deepEqual(groupSelectedInMeal([toast, egg], ['a', 'd'], 'x'), { ok: false, error: 'NOT_TOP_LEVEL', id: 'a' });
    assert.deepEqual(groupSelectedInMeal([a, b], ['a', 'z'], 'x'), { ok: false, error: 'NOT_FOUND', id: 'z' });
  });
});

describe('ungroup / extract / add / remove component', () => {
  const toast = { ...groupItemsAsCompositeDish([a, b, c], 'טוסט'), itemTime: '08:30' };

  it('ungroup puts the parts in the dish place with the dish time; pot plates and plain items refused', () => {
    const r = ungroupDishInMeal([egg, toast], toast.id);
    assert.ok(r.ok);
    assert.deepEqual(r.items.map((i) => i.id), ['d', 'a', 'b', 'c']);
    assert.ok(r.released.every((x) => x.itemTime === '08:30'));
    assert.deepEqual(ungroupDishInMeal([egg], 'd'), { ok: false, error: 'NOT_A_DISH', id: 'd' });
    assert.deepEqual(ungroupDishInMeal([pot], pot.id), { ok: false, error: 'POT_PLATE', id: pot.id });
  });

  it('undo of ungroup: untouched gives the same dish back; edits kept, removed parts stay out', () => {
    const r = ungroupDishInMeal([egg, toast, pot], toast.id);
    assert.ok(r.ok);
    const back = regroupReleasedDish(r.items, toast, r.released);
    assert.deepEqual(back.map((i) => i.id), ['d', toast.id, pot.id]);
    assert.equal(back[1], toast);
    assert.equal(regroupReleasedDish(back, toast, r.released), back);

    const changed = r.items
      .filter((i) => i.id !== 'a')
      .map((i) => (i.id === 'b' ? { ...i, macros: { ...i.macros, calories: 40 } } : i));
    const partial = regroupReleasedDish(changed, toast, r.released);
    assert.deepEqual(partial.map((i) => i.id), ['d', toast.id, pot.id]);
    assert.deepEqual(partial[1].components!.map((x) => x.id), ['b', 'c']);
    assert.equal(partial[1].macros.calories, 140);

    assert.deepEqual(regroupReleasedDish([egg], toast, r.released), [egg]);
  });

  it('extract moves one part right after the dish and re-sums it', () => {
    const r = extractComponentFromDish([toast, egg], toast.id, 'b');
    assert.ok(r.ok);
    assert.deepEqual(r.items.map((i) => i.id), [toast.id, 'b', 'd']);
    assert.equal(r.items[0].macros.calories, 250);
    assert.equal(r.extracted.itemTime, '08:30');
  });

  it('add into a dish takes plain items only and removes them from the top level', () => {
    const r = addItemsToDish([toast, egg], toast.id, { itemIds: ['d'] });
    assert.ok(r.ok);
    assert.equal(r.items.length, 1);
    assert.equal(r.dish.macros.calories, 350);
    const other = groupItemsAsCompositeDish([it0('x', 'x', 1), it0('y', 'y', 1)], 'אחר');
    assert.equal((addItemsToDish([toast, other], toast.id, { itemIds: [other.id] }) as { error: string }).error, 'DISH_NOT_ALLOWED');
    assert.equal((addItemsToDish([pot, egg], pot.id, { itemIds: ['d'] }) as { error: string }).error, 'POT_PLATE');
    const n = addItemsToDish([toast], toast.id, { newItems: [it0('n', 'חמאה', 70)] });
    assert.ok(n.ok);
    assert.equal(n.dish.components!.length, 4);
  });

  it('removing the last component removes the dish', () => {
    const one = groupItemsAsCompositeDish([a, b], 'x');
    const r1 = removeComponentFromDish([one], one.id, 'a');
    assert.ok(r1.ok && !r1.dishRemoved && r1.items[0].components!.length === 1);
    const r2 = removeComponentFromDish(r1.items, one.id, 'b');
    assert.ok(r2.ok && r2.dishRemoved && r2.items.length === 0);
  });
});

describe('history of splits and extractions (moves, not deletes)', () => {
  const toast = groupItemsAsCompositeDish([a, b, c], 'טוסט');

  it('a split dish: no removedItem on the dish, parts recorded as moved out', () => {
    const changes = computeMealItemChanges([toast, egg], [a, b, c, egg]);
    const dish = changes.find((x) => x.itemId === toast.id)!;
    assert.equal(dish.ungrouped, true);
    assert.equal(dish.removedItem, undefined);
    assert.deepEqual(changes.filter((x) => x.movedOutOfItemId === toast.id).map((x) => x.itemId).sort(), ['a', 'b', 'c']);
    const { entry } = appendMealHistoryEntry(meal([toast, egg]), [a, b, c, egg], { kind: 'manual_edit', actorId: 't', actorName: 'T', actorRole: 'trainee' });
    assert.equal(entry!.summary, 'פורקה המנה "טוסט"');
  });

  it('an extracted part: the dish is updated, the part is moved out', () => {
    const r = extractComponentFromDish([toast], toast.id, 'b');
    assert.ok(r.ok);
    const changes = computeMealItemChanges([toast], r.items);
    assert.equal(changes.find((x) => x.itemId === 'b')!.movedOutOfItemId, toast.id);
    assert.equal(changes.find((x) => x.itemId === toast.id)!.changeKind, 'updated');
  });

  it('a coach split: no deleted-dish notice; parts get an "edited" badge, not "new"', () => {
    const res = applyCoachDiffToMeal({ prevMeal: meal([toast]), nextMeal: meal([a, b, c]), coachId: 'c1', coachName: 'Coach', nowIso: '2026-12-20T10:00:00.000Z' });
    assert.equal((res.meal.pendingCoachDeletedItems || []).length, 0);
    assert.ok(res.meal.items.every((i) => i.coachBadge === 'edited' && /טוסט/.test(i.coachPrevSummary || '')));
  });
});
