import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildItemsFromSavedMeal, buildPotPlateFromPreset, potRawIngredients } from '@/lib/savedMealLog';
import { clampYieldGrams, computeYieldPortionDish, recalculateParentDish, removeComponentFromDish, scaleLoggedItemToGrams } from '@/lib/compositeDishes';
import type { LoggedFoodItem, SavedMealPreset } from '@/types/nutrition';

const item = (id: string, name: string, grams: number, calories: number, extra: Partial<LoggedFoodItem> = {}): LoggedFoodItem => ({
  id, name, grams, quantity: 1, unitLabel: 'גרם', source: 'manual', macros: { calories, protein: 0, carbs: 0, fat: 0 }, ...extra,
});

const pot: Pick<SavedMealPreset, 'id' | 'title' | 'items' | 'presetKind' | 'recipeYieldGrams'> = {
  id: 'sm-pot', title: 'סיר', presetKind: 'dish', recipeYieldGrams: 2000,
  items: [item('d', 'סיר', 2200, 3000, { components: [item('r1', 'בשר', 1500, 2500), item('r2', 'רוטב', 700, 500)] })],
};

describe('savedMealLog', () => {
  it('a home pot needs plate grams and refuses servings', () => {
    assert.deepEqual(buildItemsFromSavedMeal(pot, { idPrefix: 't' }), { ok: false, error: 'POT_NEEDS_SERVING_GRAMS' });
    assert.deepEqual(buildItemsFromSavedMeal(pot, { idPrefix: 't', servings: 2, servingGrams: 200 }), { ok: false, error: 'SERVINGS_NOT_FOR_POT' });
  });

  it('a pot plate is plate/yield of the pot with fresh component ids', () => {
    const r = buildItemsFromSavedMeal(pot, { idPrefix: 't', servingGrams: 200 });
    assert.ok(r.ok);
    assert.equal(r.items.length, 1);
    assert.equal(r.potPlateGrams, 200);
    assert.equal(r.items[0].macros.calories, 300);
    assert.equal(r.items[0].sourcePresetId, 'sm-pot');
    const ids = r.items[0].components!.map((c) => c.id);
    assert.ok(!ids.includes('r1') && !ids.includes('r2'));
    const second = buildPotPlateFromPreset(pot, 200)!;
    assert.notDeepEqual(second.components!.map((c) => c.id), ids, 'two plates never share component ids');
  });

  it('a dish preset with several items becomes one dish; a meal preset keeps its items; servings scale', () => {
    const dish = buildItemsFromSavedMeal({ id: 'd', title: 'טוסט', presetKind: 'dish', items: [item('a', 'חלה', 60, 160), item('b', 'גבינה', 40, 100)] }, { idPrefix: 't' });
    assert.ok(dish.ok);
    assert.equal(dish.items.length, 1);
    assert.equal(dish.items[0].name, 'טוסט');
    assert.equal(dish.items[0].macros.calories, 260);
    const meal = buildItemsFromSavedMeal({ id: 'm', title: 'בוקר', items: [item('a', 'חלה', 60, 160), item('b', 'גבינה', 40, 100)] }, { idPrefix: 't', servings: 2 });
    assert.ok(meal.ok);
    assert.deepEqual(meal.items.map((i) => i.grams), [120, 80]);
    assert.ok(meal.items.every((i) => i.sourcePresetId === 'm' && i.id !== 'a' && i.id !== 'b'));
    assert.deepEqual(buildItemsFromSavedMeal({ id: 'm', title: 'x', items: [item('a', 'חלה', 60, 160)] }, { idPrefix: 't', servingGrams: 100 }), { ok: false, error: 'SERVING_GRAMS_NOT_FOR_POT' });
    assert.deepEqual(buildItemsFromSavedMeal({ id: 'm', title: 'x', items: [] }, { idPrefix: 't' }), { ok: false, error: 'EMPTY' });
  });

  it('potRawIngredients flattens the pot dish into its raw ingredients', () => {
    assert.deepEqual(potRawIngredients(pot).map((i) => i.id), ['r1', 'r2']);
  });

  it('A2: a pot bigger than 10 kg keeps its real yield', () => {
    assert.equal(clampYieldGrams(15000), 15000);
    assert.equal(clampYieldGrams(25000), 20000);
    const plate = computeYieldPortionDish({ title: 'x', rawIngredients: [item('r', 'r', 15000, 15000)], cookedYieldGrams: 15000, servingGrams: 300 });
    assert.equal(plate.macros.calories, 300, 'was 450 when the yield was clamped to 10 kg');
  });
});

describe('pot plate weight after a re-sum (GAPS H59 item 7)', () => {
  const raw = (id: string, grams: number, kcal: number): LoggedFoodItem => ({
    id, name: id, grams, quantity: 1, unitLabel: 'גרם', source: 'manual', macros: { calories: kcal, protein: 0, carbs: 0, fat: 0 },
  });
  // raw pot 2200 g -> cooked 2000 g
  const plate = () => computeYieldPortionDish({ title: 'קציצות', rawIngredients: [raw('meat', 1500, 2500), raw('sauce', 700, 500)], cookedYieldGrams: 2000, servingGrams: 200 });

  it('a re-sum (the server sanitizer does one on every save) keeps the plate weight, not the raw weight', () => {
    const p = plate();
    assert.equal(p.potCookedPerRawGram, 0.9091);
    assert.ok(p.components!.every((c) => c.potIngredient));
    const r = recalculateParentDish(p);
    assert.equal(r.grams, 200);
    assert.equal(r.macros.calories, 300);
    assert.equal(r.unitLabel, 'מנה מהסיר (200 גרם · מתוך 2000g)');
  });

  it('editing a pot ingredient changes the plate by its cooked equivalent; something added on the plate counts 1:1', () => {
    const p = plate();
    const meat = p.components![0]; // 136.4 g raw-relative
    const less = recalculateParentDish({ ...p, components: [{ ...meat, grams: meat.grams - 22 }, p.components![1]] });
    assert.equal(less.grams, 180, '22 g raw less = 20 g cooked less');
    const topped = recalculateParentDish({ ...p, components: [...p.components!, raw('cheese', 30, 100)] });
    assert.equal(topped.grams, 230);
    const removed = removeComponentFromDish([p], p.id, p.components![1].id);
    assert.ok(removed.ok);
    if (removed.ok) assert.equal(removed.items[0].grams, Math.round(meat.grams * 0.9091 * 10) / 10);
  });

  it('typing a new plate weight scales to exactly that weight', () => {
    const p = recalculateParentDish(plate());
    const scaled = scaleLoggedItemToGrams(p, 300);
    assert.equal(scaled.grams, 300);
    assert.ok(Math.abs(scaled.macros.calories - 450) <= 1, String(scaled.macros.calories)); // per-component rounding
  });

  it('a pot recipe (the saved whole pot, no ratio) still sums its raw ingredients', () => {
    const recipe = recalculateParentDish({ ...raw('pot', 0, 0), recipeYieldGrams: 2000, components: [raw('meat', 1500, 2500), raw('sauce', 700, 500)] });
    assert.equal(recipe.grams, 2200);
  });
});
