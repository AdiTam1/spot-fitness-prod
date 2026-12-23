import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildSanitizedSavedPreset } from '@/lib/savedMealPreset';
import { computeYieldPortionDish } from '@/lib/compositeDishes';
import { buildItemsFromSavedMeal } from '@/lib/savedMealLog';
import type { LoggedFoodItem, SavedMealPreset } from '@/types/nutrition';

const raw = (id: string, grams: number, kcal: number): LoggedFoodItem => ({
  id, name: id, grams, quantity: 1, unitLabel: 'גרם', source: 'manual', macros: { calories: kcal, protein: 0, carbs: 0, fat: 0 },
});
const passItems = (r: unknown) => (Array.isArray(r) ? (r as LoggedFoodItem[]) : []);
const potDish: LoggedFoodItem = { ...raw('pot', 2200, 3000), recipeYieldGrams: 2000, components: [raw('meat', 1500, 2500), raw('sauce', 700, 500)] };
const pot = { id: 'sm-pot', title: 'קציצות', presetKind: 'dish', recipeYieldGrams: 2000, items: [potDish] } as SavedMealPreset;

describe('saved meal builder: the home-pot flag (GAPS H59 item 8)', () => {
  it('an explicit 0 turns a pot back into a plain saved meal, its dish included; it then logs as it is', () => {
    const next = buildSanitizedSavedPreset({ recipeYieldGrams: 0 }, pot, passItems)!;
    assert.equal(next.recipeYieldGrams, undefined);
    assert.equal(next.items[0].recipeYieldGrams, undefined, 'the dish inside no longer looks like a pot');
    const logged = buildItemsFromSavedMeal(next, { idPrefix: 't' });
    assert.ok(logged.ok);
    if (logged.ok) assert.equal(logged.items[0].grams, 2200, 'no plate weight asked: the saved amounts as they are');
  });

  it('omitted, or a value that is not a number, keeps the stored yield; a positive number sets it', () => {
    assert.equal(buildSanitizedSavedPreset({ title: 'קציצות של אמא' }, pot, passItems)!.recipeYieldGrams, 2000);
    assert.equal(buildSanitizedSavedPreset({ recipeYieldGrams: 'abc' as never }, pot, passItems)!.recipeYieldGrams, 2000);
    assert.equal(buildSanitizedSavedPreset({ recipeYieldGrams: 1800 }, pot, passItems)!.recipeYieldGrams, 1800);
  });

  it('a logged pot plate kept inside a saved meal keeps its own yield when the flag is cleared', () => {
    const plate = computeYieldPortionDish({ title: 'צלחת', rawIngredients: [raw('a', 1000, 1000)], cookedYieldGrams: 800, servingGrams: 200 });
    const meal = { id: 'sm-m', title: 'ארוחה', recipeYieldGrams: 500, items: [plate, raw('bread', 50, 120)] } as SavedMealPreset;
    const next = buildSanitizedSavedPreset({ recipeYieldGrams: 0 }, meal, passItems)!;
    assert.equal(next.items[0].recipeYieldGrams, 800);
  });
});
