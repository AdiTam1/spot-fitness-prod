import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  finalizeInedibleBasis,
  hasInedibleToggle,
  hasPrepAlternative,
  inedibleLabel,
  aiValuesLabel,
  catalogValueSets,
  itemStateSummary,
  parseCatalogRefField,
  swapCatalogValues,
  parseVariantField,
  shortOtherLabel,
  swapVariant,
  parseInedibleField,
  parsePrepFields,
  swapPrepState,
  toEdibleBasisForPrompt,
  toggleInedible,
} from '../prepState';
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

describe('inedible part in the reported weight (bones / peel / pit)', () => {
  const wings = (over: Partial<LoggedFoodItem> = {}): LoggedFoodItem => ({
    id: 'w', name: 'כנפיים', unitLabel: '300 גרם', quantity: 1, grams: 300, source: 'ai-text', inputConfidence: 'reported',
    per100g: { calories: 200, protein: 20, carbs: 0, fat: 13 },
    macros: { calories: 600, protein: 60, carbs: 0, fat: 39 },
    inedible: { part: 'עצמות', edibleFraction: 0.6, included: true },
    ...over,
  });

  it('parseInedibleField keeps a sane basis and drops the rest', () => {
    assert.deepEqual(parseInedibleField({ inedible: { part: 'עצמות', edibleFraction: 0.65, included: true } }, deps),
      { inedible: { part: 'עצמות', edibleFraction: 0.65, included: true } });
    assert.equal(parseInedibleField({ inedible: { part: 'עם קליפה', edibleFraction: 0.7 } }, deps).inedible?.part, 'קליפה');
    assert.equal(parseInedibleField({ inedible: { part: 'עצמות', edibleFraction: 0.7 } }, deps).inedible?.included, false);
    assert.deepEqual(parseInedibleField({ inedible: { part: 'עצמות', edibleFraction: 1 } }, deps), {});
    assert.deepEqual(parseInedibleField({ inedible: { part: 'עצמות', edibleFraction: 0.05 } }, deps), {});
    assert.deepEqual(parseInedibleField({ inedible: { part: '', edibleFraction: 0.6 } }, deps), {});
    assert.deepEqual(parseInedibleField({}, deps), {});
  });

  it('finalize scales a reported weight that includes bones; grams stay as reported', () => {
    const out = finalizeInedibleBasis(wings(), false);
    assert.equal(out.grams, 300);
    assert.equal(out.per100g!.calories, 120);
    assert.equal(out.macros.calories, 360);
    assert.equal(out.inedible?.included, true);
    // Edible-only choice: nothing to scale.
    assert.equal(finalizeInedibleBasis(wings({ inedible: { part: 'עצמות', edibleFraction: 0.6, included: false } }), false).macros.calories, 600);
  });

  it('finalize drops the toggle when the user gave no grams (estimated weight) and on dish parents', () => {
    const est = finalizeInedibleBasis(wings({ inputConfidence: 'visual-estimate' }), false);
    assert.equal(est.inedible, undefined);
    assert.equal(est.macros.calories, 600);
    // The meal's grams field counts as user grams.
    assert.equal(finalizeInedibleBasis(wings({ inputConfidence: 'visual-estimate' }), true).macros.calories, 360);
    const dish = finalizeInedibleBasis(wings({ components: [wings({ id: 'c' })] }), false);
    assert.equal(dish.inedible, undefined);
    assert.equal(dish.components![0].macros.calories, 360);
  });

  it('toggle swaps with/without on the same grams and back, prep alternative follows the basis', () => {
    const start = finalizeInedibleBasis(
      wings({ prepState: 'צלוי', prepAlternative: { stateLabel: 'מטוגן', gramsRatio: 1, per100g: { calories: 290, protein: 18, carbs: 8, fat: 20 } } }),
      false
    );
    assert.equal(start.prepAlternative!.per100g.calories, 174);
    assert.ok(hasInedibleToggle(start));
    const off = toggleInedible(start);
    assert.equal(off.grams, 300);
    assert.equal(off.inedible?.included, false);
    assert.equal(off.macros.calories, 600);
    assert.equal(off.prepAlternative!.per100g.calories, 290);
    const back = toggleInedible(off);
    assert.equal(back.macros.calories, 360);
    // Both toggles compose: swap prep on the bone-in weight.
    assert.equal(swapPrepState(start).macros.calories, Math.round(174 * 3));
    assert.equal(inedibleLabel(start.inedible!), 'עם עצמות');
    assert.equal(inedibleLabel(start.inedible!, false), 'בלי עצמות');
  });

  it('prompt basis shows the model edible values, so an echoed item is not scaled twice', () => {
    const stored = finalizeInedibleBasis(wings(), false);
    const shown = toEdibleBasisForPrompt(stored);
    assert.equal(shown.per100g!.calories, 200);
    assert.equal(finalizeInedibleBasis(shown, false).macros.calories, 360);
  });
});

describe('composition variant (with skin / skinless, drained / in oil)', () => {
  const thigh = (over: Partial<LoggedFoodItem> = {}): LoggedFoodItem => ({
    id: 't', name: 'פרגית', unitLabel: '200 גרם', quantity: 1, grams: 200, source: 'ai-text', inputConfidence: 'reported',
    per100g: { calories: 230, protein: 24, carbs: 0, fat: 15 },
    macros: { calories: 460, protein: 48, carbs: 0, fat: 30 },
    variantAlternative: { currentLabel: 'עם עור', otherLabel: 'בלי עור', per100g: { calories: 180, protein: 26, carbs: 0, fat: 8.5 } },
    ...over,
  });

  it('parseVariantField keeps a plausible alternative and drops the rest', () => {
    const v = parseVariantField({ variantAlternative: thigh().variantAlternative }, deps).variantAlternative;
    assert.equal(v?.otherLabel, 'בלי עור');
    assert.deepEqual(parseVariantField({ variantAlternative: { currentLabel: 'עם עור', otherLabel: 'עם עור', per100g: { calories: 180, protein: 26, carbs: 0, fat: 8.5 } } }, deps), {});
    assert.deepEqual(parseVariantField({ variantAlternative: { currentLabel: 'א', otherLabel: 'ב', per100g: { calories: 900, protein: 1, carbs: 1, fat: 1 } } }, deps), {});
    assert.deepEqual(parseVariantField({}, deps), {});
  });

  it('swap keeps grams, swaps values and labels, and swaps back', () => {
    const off = swapVariant(thigh());
    assert.equal(off.grams, 200);
    assert.equal(off.macros.calories, 360);
    assert.equal(off.variantAlternative?.currentLabel, 'בלי עור');
    assert.equal(off.variantAlternative?.per100g.calories, 230);
    assert.equal(swapVariant(off).macros.calories, 460);
  });

  it('all three toggles compose: prep and bones carry the variant along', () => {
    const start = thigh({
      prepState: 'צלוי',
      prepAlternative: { stateLabel: 'מטוגן', gramsRatio: 1, per100g: { calories: 276, protein: 22, carbs: 6, fat: 18 } },
      inedible: { part: 'עצמות', edibleFraction: 0.75, included: false },
    });
    // Prep swap moves the variant by the same ratio (230 -> 276 = x1.2): skinless fried ~216.
    const fried = swapPrepState(start);
    assert.equal(fried.variantAlternative!.per100g.calories, 216);
    // Carbs 0 -> 6 has no ratio: the variant gets the same difference.
    assert.equal(fried.variantAlternative!.per100g.carbs, 6);
    // Bones on: every alternative is scaled to the weight as weighed.
    const bones = toggleInedible(fried);
    assert.equal(bones.variantAlternative!.per100g.calories, 162);
    assert.equal(bones.prepAlternative!.per100g.calories, 173);
    // Variant swap moves the prep alternative the same way.
    const skinless = swapVariant(bones);
    assert.equal(skinless.macros.calories, Math.round(162 * 2));
    assert.ok(skinless.prepAlternative!.per100g.calories < 173);
  });

  it('labels for pills and the coach view', () => {
    assert.equal(shortOtherLabel('עם עור', 'בלי עור'), 'בלי');
    assert.equal(shortOtherLabel('מסוננת', 'בשמן'), 'בשמן');
    assert.equal(itemStateSummary(thigh({ prepState: 'צלוי', inedible: { part: 'עצמות', edibleFraction: 0.75, included: true } })), 'צלוי · עם עצמות · עם עור');
    assert.equal(itemStateSummary({ ...thigh(), variantAlternative: undefined }), '');
  });
});

describe('AI values vs a generic catalog row ("הערכת AI" <-> "AI ומאגר")', () => {
  const rice = (over: Partial<LoggedFoodItem> = {}): LoggedFoodItem => ({
    id: 'r', name: 'אורז', unitLabel: '200 גרם', quantity: 1, grams: 200, source: 'ai-text', inputConfidence: 'reported',
    per100g: { calories: 155, protein: 3, carbs: 33, fat: 0.5 },
    macros: { calories: 310, protein: 6, carbs: 66, fat: 1 },
    catalogRef: { id: 'cat-rice', name: 'אורז לבן מבושל', otherPer100g: { calories: 130, protein: 2.7, carbs: 28, fat: 0.3 }, applied: false },
    ...over,
  });

  it('swap applies the catalog values (same grams), sets the match id, and swaps back to the AI values', () => {
    const cat = swapCatalogValues(rice());
    assert.equal(cat.grams, 200);
    assert.equal(cat.macros.calories, 260);
    assert.equal(cat.matchedCatalogId, 'cat-rice');
    assert.equal(cat.catalogRef?.applied, true);
    assert.equal(aiValuesLabel(cat), 'AI ומאגר');
    const back = swapCatalogValues(cat);
    assert.equal(back.macros.calories, 310);
    assert.equal(back.matchedCatalogId, undefined);
    assert.equal(aiValuesLabel(back), 'הערכת AI');
  });

  it('the other toggles keep both value sets consistent', () => {
    const start = rice({ prepState: 'מבושל', prepAlternative: { stateLabel: 'יבש', gramsRatio: 1, per100g: { calories: 360, protein: 7, carbs: 79, fat: 0.6 } } });
    // Catalog on: the prep alternative moves by the same ratio (155 -> 130).
    const cat = swapCatalogValues(start);
    assert.equal(cat.prepAlternative!.per100g.calories, Math.round((360 * 130) / 155));
    // Prep swap on the catalog values moves both stored sets too.
    const dry = swapPrepState(cat);
    const sets = catalogValueSets(dry)!;
    assert.equal(sets.catalog.calories, dry.per100g!.calories);
    assert.ok(sets.ai.calories > sets.catalog.calories);
    assert.equal(catalogValueSets(start)!.catalog.calories, 130);
    assert.equal(catalogValueSets(start)!.ai.calories, 155);
    // Back to AI on the dry state, then back to cooked: the original AI values return.
    assert.equal(swapPrepState(swapCatalogValues(dry)).per100g!.calories, 155);
  });

  it('parseCatalogRefField keeps a sane ref and drops a broken one', () => {
    assert.equal(parseCatalogRefField({ catalogRef: rice().catalogRef }, deps).catalogRef?.name, 'אורז לבן מבושל');
    assert.deepEqual(parseCatalogRefField({ catalogRef: { ...rice().catalogRef, otherPer100g: { calories: 900, protein: 1, carbs: 1, fat: 1 } } }, deps), {});
    assert.deepEqual(parseCatalogRefField({ catalogRef: { ...rice().catalogRef, id: '' } }, deps), {});
  });
});
