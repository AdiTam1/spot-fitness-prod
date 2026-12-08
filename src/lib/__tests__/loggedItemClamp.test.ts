import { describe, it } from 'node:test';
import { MAX_ITEM_GRAMS, MAX_ITEM_KCAL } from '../itemLimits';
import assert from 'node:assert/strict';
import { clampLoggedItems, MAX_ITEMS_PER_MEAL } from '../loggedItemClamp';
import type { LoggedFoodItem } from '@/types/nutrition';

const item = (over: Record<string, unknown> = {}): LoggedFoodItem =>
  ({
    id: 'i1',
    name: 'אורז <b>',
    grams: 150,
    quantity: 1.5,
    unitLabel: 'כוס',
    itemTime: '12:30',
    macros: { calories: 195, protein: 4.1, carbs: 42.3, fat: 0.4 },
    ...over,
  }) as unknown as LoggedFoodItem;

describe('clampLoggedItems', () => {
  it('returns the same array and the same objects when every value is sane', () => {
    const items = [item(), item({ id: 'i2', components: [item({ id: 'c1' })] })];
    const out = clampLoggedItems(items);
    assert.equal(out, items);
    assert.equal(out[0], items[0]);
  });

  it('does not touch strings or unknown fields (names keep markup characters; nothing is dropped)', () => {
    const it0 = item({ coachBadge: 'new', custom: { a: 1 } } as never);
    const [out] = clampLoggedItems([item({ grams: 1e12 }), it0]);
    assert.equal(out.grams, MAX_ITEM_GRAMS);
    assert.equal(out.name, 'אורז <b>');
    const kept = clampLoggedItems([it0])[0] as unknown as Record<string, unknown>;
    assert.deepEqual(kept.custom, { a: 1 });
  });

  it('bounds garbage numbers (NaN, strings, negatives, huge) and coerces numeric strings', () => {
    const [a, b, c] = clampLoggedItems([
      item({ grams: -5, macros: { calories: 1e9, protein: 'x', carbs: '12', fat: Number.NaN } }),
      item({ id: 'b', quantity: 'abc' }),
      item({ id: 'c', macros: { calories: 100, protein: 1, carbs: 1, fat: 1 } }),
    ]);
    assert.equal(a.grams, 0);
    assert.deepEqual(a.macros, { calories: MAX_ITEM_KCAL, protein: 0, carbs: 12, fat: 0 });
    assert.equal(b.quantity, 0);
    assert.equal(c.macros.calories, 100);
  });

  it('drops null / non-object items and components instead of crashing later code', () => {
    const out = clampLoggedItems([item(), null, 'x', item({ id: 'i2', components: [null, item({ id: 'c1' })] })] as never);
    assert.equal(out.length, 2);
    assert.deepEqual(out[1].components?.map((c) => c.id), ['c1']);
  });

  it('clamps components and caps the list length; tolerates missing/invalid input', () => {
    const comps = clampLoggedItems([item({ components: [item({ id: 'c', grams: 9e9 })] })]);
    assert.equal(comps[0].components?.[0].grams, MAX_ITEM_GRAMS);
    const many = Array.from({ length: MAX_ITEMS_PER_MEAL + 20 }, (_, i) => item({ id: `i${i}` }));
    assert.equal(clampLoggedItems(many).length, MAX_ITEMS_PER_MEAL);
    assert.deepEqual(clampLoggedItems(undefined), []);
    assert.deepEqual(clampLoggedItems('x' as never), []);
  });
});
