import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { hasPrepAlternative, parsePrepFields, swapPrepState } from '../prepState';
import type { LoggedFoodItem } from '@/types/nutrition';

const deps = {
  sanitizeText: (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : ''),
  sanitizeNumber: (v: unknown, min: number, max: number, fb: number) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.min(max, Math.max(min, n)) : fb;
  },
};

const rice = (over: Record<string, unknown> = {}) => ({
  prepState: 'מבושל',
  prepAlternative: { stateLabel: 'יבש', gramsRatio: 0.4, per100g: { calories: 360, protein: 7, carbs: 79, fat: 0.6 } },
  ...over,
});

describe('parsePrepFields', () => {
  it('accepts a state with a plausible alternative', () => {
    const r = parsePrepFields(rice(), deps);
    assert.equal(r.prepState, 'מבושל');
    assert.equal(r.prepAlternative?.stateLabel, 'יבש');
    assert.equal(r.prepAlternative?.gramsRatio, 0.4);
  });
  it('drops an alternative whose macros are impossible, or whose ratio is absurd, or that repeats the state', () => {
    assert.equal(parsePrepFields(rice({ prepAlternative: { stateLabel: 'יבש', gramsRatio: 0.4, per100g: { calories: 900, protein: 1, carbs: 1, fat: 1 } } }), deps).prepAlternative, undefined);
    assert.equal(parsePrepFields(rice({ prepAlternative: { stateLabel: 'יבש', gramsRatio: 50, per100g: { calories: 360, protein: 7, carbs: 79, fat: 0.6 } } }), deps).prepAlternative, undefined);
    assert.equal(parsePrepFields(rice({ prepAlternative: { stateLabel: 'מבושל', gramsRatio: 1, per100g: { calories: 130, protein: 2.7, carbs: 28, fat: 0.3 } } }), deps).prepAlternative, undefined);
  });
  it('ignores an alternative without a current state, and missing fields', () => {
    assert.deepEqual(parsePrepFields({ prepAlternative: rice().prepAlternative }, deps), {});
    assert.deepEqual(parsePrepFields({}, deps), {});
    assert.deepEqual(parsePrepFields({ prepState: 'אפוי' }, deps), { prepState: 'אפוי' });
  });
});

describe('swapPrepState', () => {
  const item = (): LoggedFoodItem =>
    ({
      id: 'a', name: 'אורז', unitLabel: '150 גרם', quantity: 1, grams: 150,
      per100g: { calories: 130, protein: 2.7, carbs: 28, fat: 0.3 },
      macros: { calories: 195, protein: 4, carbs: 42, fat: 0.5 },
      source: 'ai-photo',
      ...parsePrepFields(rice(), deps),
    }) as LoggedFoodItem;

  it('switches grams, per100g and macros, and swaps back to the original exactly', () => {
    const a = item();
    assert.equal(hasPrepAlternative(a), true);
    const b = swapPrepState(a);
    assert.equal(b.prepState, 'יבש');
    assert.equal(b.grams, 60);
    assert.equal(b.macros.calories, 216);
    const c = swapPrepState(b);
    assert.equal(c.prepState, 'מבושל');
    assert.equal(c.grams, 150);
    assert.equal(c.per100g?.calories, 130);
    assert.equal(c.macros.calories, 195);
  });
  it('same-weight alternative (user-reported grams) changes only the values', () => {
    const a = { ...item(), prepAlternative: { ...item().prepAlternative!, gramsRatio: 1 } };
    const b = swapPrepState(a);
    assert.equal(b.grams, 150);
    assert.equal(b.macros.calories, 540);
  });
  it('is a no-op without an alternative', () => {
    const a = { ...item(), prepAlternative: undefined };
    assert.equal(swapPrepState(a), a);
  });
});
