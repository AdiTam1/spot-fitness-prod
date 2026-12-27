import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { adjustMealFallback } from '../adjustMealFallback';
import type { LoggedFoodItem } from '@/types/nutrition';

const mk = (id: string, name: string, grams: number, calories: number, components?: LoggedFoodItem[]): LoggedFoodItem => ({
  id, name, grams, quantity: 1, unitLabel: `${grams} גרם`, source: 'manual',
  macros: { calories, protein: 5, carbs: 10, fat: 3 }, ...(components ? { components } : {}),
});
const toast = () => mk('t', 'טוסט', 300, 800, [mk('a', 'חלה', 240, 600), mk('b', 'גבינה צהובה', 60, 200)]);
const salad = () => mk('s', 'סלט ירקות', 200, 60);
const rice = () => mk('r', 'אורז לבן', 150, 195);
const run = (prompt: string, items = [toast(), salad(), rice()]) =>
  adjustMealFallback(items, prompt)?.map((i) => [i.id, i.grams, ...(i.components || []).map((c) => c.grams)]) ?? null;

describe('adjustMealFallback', () => {
  it('changes the named item only, a dish together with its components', () => {
    assert.deepEqual(run('הטוסט היה 150 גרם'), [['t', 150, 120, 30], ['s', 200], ['r', 150]]);
    assert.deepEqual(run('האורז 120 גרם'), [['t', 300, 240, 60], ['s', 200], ['r', 120]]);
    assert.deepEqual(run('חצי מהסלט'), [['t', 300, 240, 60], ['s', 100], ['r', 150]]);
    assert.deepEqual(run('גבינה צהובה 30 גרם'), [['t', 270, 240, 30], ['s', 200], ['r', 150]]);
  });
  it('scales the whole meal only when no food is named', () => {
    assert.deepEqual(run('אכלתי חצי'), [['t', 150, 120, 30], ['s', 100], ['r', 75]]);
    assert.deepEqual(run('כמות כפולה'), [['t', 600, 480, 120], ['s', 400], ['r', 300]]);
  });
  it('removes named items, several clauses at once', () => {
    assert.deepEqual(run('בלי סלט ובלי גבינה'), [['t', 240, 240], ['r', 150]]);
    assert.deepEqual(run('לא אכלתי את האורז, הסלט היה 100 גרם'), [['t', 300, 240, 60], ['s', 100]]);
  });
  it('a weight without a name fits only a single item', () => {
    assert.deepEqual(run('היה 100 גרם', [rice()]), [['r', 100]]);
    assert.equal(run('היה 100 גרם'), null);
  });
  it('refuses what it cannot be sure about instead of changing another item', () => {
    for (const p of [
      'היה גם 30 גרם טחינה', 'הפסטה הייתה 120 גרם', 'במקום אורז אכלתי פסטה', 'האורז הוא בעצם פסטה', 'בלי טחינה',
      'חצי שניצל', 'הטוסט היה 150 גרם ועוד 30 גרם טחינה', 'בלי סלט, הרוטב היה חריף', 'האורז היה 0 גרם', 'האורז היה 150 גרם', '',
    ]) assert.equal(run(p), null, p);
    assert.equal(run('סלט 100 גרם', [mk('1', 'סלט ירקות', 200, 60), mk('2', 'סלט חסה', 200, 40)]), null, 'two foods fit the name');
  });
  it('keeps untouched items as the same objects', () => {
    const items = [toast(), salad()];
    assert.equal(adjustMealFallback(items, 'סלט 100 גרם')![0], items[0]);
  });
});
