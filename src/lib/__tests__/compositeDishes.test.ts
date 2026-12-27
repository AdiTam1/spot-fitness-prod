import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  displayAmountLabel,
  applyManualMacroEdit,
  per100gMatchesMacros,
  recalculateParentDish,
  scaleCompositeDishByFactor,
  scaleLoggedItemToGrams,
  scaleSimpleFoodItemGrams,
} from '../compositeDishes';
import type { LoggedFoodItem } from '@/types/nutrition';

const chicken = (): LoggedFoodItem =>
  ({
    id: 'c1',
    name: 'עוף',
    grams: 100,
    quantity: 1,
    unitLabel: '100 גרם',
    macros: { calories: 165, protein: 31, carbs: 0, fat: 3.6 },
    per100g: { calories: 165, protein: 31, carbs: 0, fat: 3.6 },
  }) as unknown as LoggedFoodItem;

const rice = (): LoggedFoodItem =>
  ({
    id: 'r1',
    name: 'אורז',
    grams: 200,
    quantity: 1,
    unitLabel: '200 גרם',
    macros: { calories: 260, protein: 5.4, carbs: 56, fat: 0.6 },
    per100g: { calories: 130, protein: 2.7, carbs: 28, fat: 0.3 },
  }) as unknown as LoggedFoodItem;

describe('manual macro edits survive grams changes', () => {
  it('a hand-edited protein is scaled, not reverted to the catalog per-100g', () => {
    const edited = applyManualMacroEdit(chicken(), 'protein', 40);
    assert.equal(edited.macros.protein, 40);
    assert.equal(edited.inputConfidence, 'reported');
    assert.equal(scaleSimpleFoodItemGrams(edited, 120).macros.protein, 48);
    assert.equal(scaleSimpleFoodItemGrams(edited, 50).macros.protein, 20);
    // untouched fields keep following the original per-100g
    assert.equal(scaleSimpleFoodItemGrams(edited, 120).macros.calories, 198);
  });

  it('typing grams digit by digit ("1","12","120") ends at the same values as a single change', () => {
    const edited = applyManualMacroEdit(chicken(), 'protein', 40);
    let step = edited;
    for (const g of [1, 12, 120]) step = scaleSimpleFoodItemGrams(step, g);
    assert.deepEqual(step.macros, scaleSimpleFoodItemGrams(edited, 120).macros);
  });

  it('an edit that cannot be a plausible per-100g falls back to ratio scaling', () => {
    // 60 g item edited to 90 g protein -> 150 g/100 g: not a valid per-100g, must not be kept
    const small = { ...chicken(), grams: 60, macros: { calories: 99, protein: 18.6, carbs: 0, fat: 2.2 } } as LoggedFoodItem;
    const edited = applyManualMacroEdit(small, 'protein', 90);
    assert.equal(edited.per100g, undefined);
    assert.equal(scaleSimpleFoodItemGrams(edited, 120).macros.protein, 180);
  });

  it('heals older saved items whose per100g no longer matches their macros', () => {
    const stale = { ...chicken(), macros: { calories: 165, protein: 40, carbs: 0, fat: 3.6 } } as LoggedFoodItem;
    assert.equal(per100gMatchesMacros(stale.per100g, stale.macros, stale.grams), false);
    assert.equal(scaleSimpleFoodItemGrams(stale, 120).macros.protein, 48);
  });

  it('untouched items still scale exactly from per100g', () => {
    assert.equal(per100gMatchesMacros(chicken().per100g, chicken().macros, 100), true);
    assert.deepEqual(scaleSimpleFoodItemGrams(chicken(), 150).macros, { calories: 248, protein: 46.5, carbs: 0, fat: 5.4 });
  });

  it('a edited ingredient inside a dish keeps its edit through x2 and exact-gram scaling', () => {
    const edited = applyManualMacroEdit(chicken(), 'protein', 40);
    const dish = recalculateParentDish({
      id: 'd', name: 'מנה', grams: 0, quantity: 1,
      macros: { calories: 0, protein: 0, carbs: 0, fat: 0 },
      components: [edited, rice()],
    } as unknown as LoggedFoodItem);
    const x2 = scaleCompositeDishByFactor(dish, 2);
    assert.equal(x2.components![0].macros.protein, 80);
    const exact = scaleLoggedItemToGrams(dish, dish.grams * 2);
    assert.equal(exact.components![0].macros.protein, 80);
  });
});

describe('scaleLoggedItemToGrams on a whole dish', () => {
  const dish = () =>
    recalculateParentDish({
      id: 'd', name: 'מנה', grams: 0, quantity: 1,
      macros: { calories: 0, protein: 0, carbs: 0, fat: 0 },
      components: [chicken(), rice()],
    } as unknown as LoggedFoodItem);

  it('honours small typed totals (no silent x0.05 floor) and keeps proportions', () => {
    const d = dish(); // 300 g
    const small = scaleLoggedItemToGrams(d, 30);
    assert.ok(Math.abs(small.grams - 30) <= 0.3, `got ${small.grams}`);
    assert.ok(Math.abs(small.components![0].grams / small.components![1].grams - 0.5) < 0.05);
  });

  it('is stable when always scaled from the same baseline', () => {
    const d = dish();
    const direct = scaleLoggedItemToGrams(d, 450);
    const viaBaseline = [4, 45, 450].reduce((_, g) => scaleLoggedItemToGrams(d, g), d);
    assert.deepEqual(viaBaseline.macros, direct.macros);
  });

  it('recalculateParentDish does not keep a stale parent per100g', () => {
    const withStale = { ...dish(), per100g: { calories: 1, protein: 1, carbs: 1, fat: 1 } } as LoggedFoodItem;
    const big = recalculateParentDish({
      ...withStale,
      components: [{ ...chicken(), grams: 10, macros: { calories: 900, protein: 0, carbs: 0, fat: 0 }, per100g: undefined } as unknown as LoggedFoodItem],
    });
    assert.equal(big.per100g, undefined);
  });
});

describe('displayAmountLabel', () => {
  const mk = (unitLabel: string, grams: number, components?: LoggedFoodItem[]): LoggedFoodItem => ({
    id: 'x', name: 'x', unitLabel, quantity: 1, grams, macros: { calories: 1, protein: 0, carbs: 0, fat: 0 }, source: 'manual',
    ...(components ? { components } : {}),
  });
  const three = [mk('גרם', 1), mk('גרם', 1), mk('גרם', 1)];
  it('corrects a stale saved weight and a bare gram unit', () => {
    assert.equal(displayAmountLabel(mk('מנה (305 גרם · 3 מרכיבים)', 274, three)), 'מנה (274 גרם · 3 מרכיבים)');
    assert.equal(displayAmountLabel(mk('305 גרם', 274)), '274 גרם');
    assert.equal(displayAmountLabel(mk('גרם', 45)), '45 גרם');
    assert.equal(displayAmountLabel(mk('2 פרוסות (60 גרם)', 45)), '45 גרם');
    assert.equal(displayAmountLabel(mk('2 × פרוסה (30 גרם)', 45)), '45 גרם');
  });
  it('leaves correct labels and serving units as they are', () => {
    assert.equal(displayAmountLabel(mk('קערה (274 גרם)', 274.3, three)), 'קערה (274 גרם)');
    assert.equal(displayAmountLabel(mk('2 × פרוסה (30 גרם)', 60)), '2 × פרוסה (30 גרם)');
    assert.equal(displayAmountLabel(mk('2 פרוסות', 60)), '2 פרוסות');
  });
});
