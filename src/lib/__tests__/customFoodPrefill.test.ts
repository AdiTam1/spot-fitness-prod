/**
 * "Fix values" builds a personal copy of a catalog/AI product: the form is filled from what the user sees,
 * zero values are left blank to be typed from the package, and the original product is never touched.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { FoodCatalogItem } from '@/types/nutrition';
import { catalogFoodToCustomPrefill } from '../customFoods';

const product = (over: Partial<FoodCatalogItem> = {}): FoodCatalogItem => ({
  id: 'shufersal-P_7290000000001',
  name: '  חטיף חלבון שוקולד ',
  brand: 'מותג',
  category: 'חטיפים',
  barcode: '7290000000001',
  per100g: { calories: 380.4, protein: 30.123, carbs: 35, fat: 12 },
  units: [
    { label: '100 גרם', grams: 100 },
    { label: 'חטיף (50 גרם)', grams: 50 },
  ],
  source: 'scraper',
  ...over,
});

describe('catalogFoodToCustomPrefill', () => {
  it('copies name, brand, barcode, rounded values and the first package unit', () => {
    const pre = catalogFoodToCustomPrefill(product());
    assert.equal(pre.name, 'חטיף חלבון שוקולד');
    assert.equal(pre.brand, 'מותג');
    assert.equal(pre.barcode, '7290000000001');
    assert.equal(pre.category, 'מוצרים אישיים');
    assert.deepEqual(pre.per100g, { calories: 380, protein: 30.12, carbs: 35, fat: 12 });
    assert.equal(pre.unitLabel, 'חטיף (50 גרם)');
    assert.equal(pre.unitGrams, 50);
  });

  it('leaves the values blank when the product shows zeros (the AI display bug, incomplete sources)', () => {
    const pre = catalogFoodToCustomPrefill(product({ per100g: { calories: 0, protein: 0, carbs: 0, fat: 0 } }));
    assert.equal(pre.per100g, null);
    assert.equal(pre.name, 'חטיף חלבון שוקולד', 'identity is still copied');
  });

  it('treats invalid numbers as missing values and skips a 100 g-only unit list', () => {
    const pre = catalogFoodToCustomPrefill(
      product({
        per100g: { calories: Number.NaN, protein: 1, carbs: 1, fat: 1 },
        units: [{ label: '100 גרם', grams: 100 }],
        barcode: undefined,
        brand: undefined,
      })
    );
    assert.equal(pre.per100g, null);
    assert.equal(pre.unitLabel, '');
    assert.equal(pre.unitGrams, null);
    assert.equal(pre.barcode, '');
    assert.equal(pre.brand, '');
  });

  it('does not mutate the source product', () => {
    const src = product();
    const before = JSON.stringify(src);
    catalogFoodToCustomPrefill(src);
    assert.equal(JSON.stringify(src), before);
  });
});
