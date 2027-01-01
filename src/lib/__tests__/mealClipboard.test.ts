import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { LoggedFoodItem, SavedMealPreset } from '@/types/nutrition';
import { computeYieldPortionDish, extractComponentFromDish, recalculateParentDish } from '@/lib/compositeDishes';
import {
  type MealClipboard,
  buildMealMove,
  clipAfterCut,
  clipboardFromPreset,
  clipboardText,
  clipboardTitle,
  collectClipboardEntries,
  dishPasteError,
  duplicateSelected,
  isMove,
  pasteIntoDishes,
  pasteIntoMeal,
  pastePhotos,
  photoOnlyPasteError,
  photosLeftText,
  presetFromClipboard,
  removeCutSources,
  removeMovedPhotos,
  removePasted,
  restoreCutSources,
  restoreMovedPhotos,
  selectedDishTargets,
} from '@/lib/mealClipboard';

const food = (id: string, grams: number, kcal: number, extra: Partial<LoggedFoodItem> = {}): LoggedFoodItem => ({
  id,
  name: id,
  unitLabel: `${grams} גרם`,
  quantity: 1,
  grams,
  macros: { calories: kcal, protein: 1, carbs: 2, fat: 3 },
  source: 'manual',
  ...extra,
});
const dish = (id: string, components: LoggedFoodItem[], extra: Partial<LoggedFoodItem> = {}) =>
  recalculateParentDish({ ...food(id, 1, 0), components, ...extra });

const salad = () => dish('salad', [food('tomato', 100, 18), food('cucumber', 100, 15), food('oil', 10, 88)]);
const plate = () => dish('plate', [food('rice', 150, 200), food('chicken', 120, 190)]);
const T = { traineeId: 't1' };
const source = { traineeId: 't1', date: '2026-01-01', mealSlotId: 'm1' };
const clipOf = (items: LoggedFoodItem[], ids: string[], mode: 'copy' | 'cut' = 'copy'): MealClipboard => ({
  mode,
  traineeId: 't1',
  title: 'x',
  source,
  entries: collectClipboardEntries(items, new Set(ids)),
});
const kcal = (items: LoggedFoodItem[]) => items.reduce((a, i) => a + i.macros.calories, 0);
const must = (r: ReturnType<typeof pasteIntoMeal>) => {
  assert.ok(r.ok, r.ok ? '' : r.error);
  return r;
};

describe('meal clipboard: what is copied', () => {
  it('a whole dish stays a dish, a partial selection gives separate items', () => {
    const items = [salad(), food('egg', 50, 70)];
    assert.deepEqual(clipOf(items, ['salad', 'egg']).entries.map((e) => e.item.name), ['salad', 'egg']);
    const part = clipOf(items, ['tomato', 'cucumber']).entries;
    assert.deepEqual(part.map((e) => e.item.name), ['tomato', 'cucumber']);
    assert.equal(part[0].ref?.parentId, 'salad');
    assert.equal(clipOf(items, ['tomato', 'cucumber', 'oil']).entries[0].item.name, 'salad');
  });

  it('coach marks, photo reasoning and the time eaten never travel, links to a personal library stay with their owner', () => {
    const it0 = food('a', 10, 10, {
      coachBadge: 'new', coachEditedBy: 'Dana', coachPrevSummary: 'p', visualReason: 'r', itemTime: '08:00',
      sourcePresetId: 'preset1', matchedCatalogId: 'cfood_1',
    });
    const clip = clipOf([it0], ['a']);
    const own = must(pasteIntoMeal([], clip, T)).items[0];
    assert.equal(own.sourcePresetId, 'preset1');
    const other = must(pasteIntoMeal([], clip, { traineeId: 't2' })).items[0];
    for (const k of ['coachBadge', 'coachEditedBy', 'coachPrevSummary', 'visualReason', 'itemTime', 'sourcePresetId', 'matchedCatalogId']) {
      assert.equal((other as unknown as Record<string, unknown>)[k], undefined, k);
    }
  });
});

describe('meal clipboard: paste', () => {
  it('into a meal: added after the existing items with new ids, again and again', () => {
    const clip = clipOf([salad()], ['salad']);
    const one = must(pasteIntoMeal([food('egg', 50, 70)], clip, T));
    const two = must(pasteIntoMeal(one.items, clip, T));
    assert.equal(two.items.length, 3);
    assert.equal(two.items[2].components?.length, 3);
    const ids = two.items.flatMap((i) => [i.id, ...(i.components || []).map((c) => c.id)]);
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(kcal(two.items), 70 + 121 * 2);
    assert.deepEqual(removePasted(two.items, two.pastedIds), one.items);
  });

  it('a dish into dishes becomes one ingredient with its name and totals, in every target', () => {
    const items = [plate(), dish('bowl', [food('pasta', 100, 150)])];
    const r = must(pasteIntoDishes(items, ['plate', 'bowl'], clipOf([salad()], ['salad']), T));
    for (const d of r.items) {
      const c = d.components!.at(-1)!;
      assert.equal(c.name, 'salad');
      assert.equal(c.grams, 210);
      assert.equal(c.macros.calories, 121);
      assert.equal(c.components, undefined);
    }
    assert.equal(r.items[0].macros.calories, 390 + 121);
    assert.equal(r.items[0].grams, 270 + 210);
  });

  it('refuses a plain item and a full meal, and changes nothing', () => {
    const clip = clipOf([food('egg', 50, 70)], ['egg']);
    assert.deepEqual(pasteIntoDishes([food('a', 1, 1)], ['a'], clip, T), { ok: false, error: 'NOT_A_DISH' });
    const full = Array.from({ length: 100 }, (_, i) => food(`f${i}`, 1, 1));
    assert.deepEqual(pasteIntoMeal(full, clip, T), { ok: false, error: 'FULL' });
  });

  it('selection targets: dishes only', () => {
    const items = [plate(), salad(), food('egg', 50, 70)];
    assert.deepEqual(selectedDishTargets(items, new Set(['plate', 'rice', 'chicken', 'salad'])), ['plate', 'salad']);
    assert.equal(selectedDishTargets(items, new Set(['plate', 'egg'])), null);
    assert.equal(selectedDishTargets(items, new Set(['plate', 'tomato'])), null);
    assert.equal(selectedDishTargets(items, new Set()), null);
  });
});

describe('meal clipboard: cut', () => {
  it('moves only inside the same trainee', () => {
    const clip = clipOf([salad()], ['salad'], 'cut');
    assert.equal(isMove(clip, 't1'), true);
    assert.equal(isMove(clip, 't2'), false);
    assert.equal(isMove({ ...clip, mode: 'copy' }, 't1'), false);
  });

  it('inside one meal: the item moves into the dish, keeps its id and the totals do not change', () => {
    const items = [food('egg', 50, 70), plate()];
    const r = must(pasteIntoDishes(items, ['plate'], clipOf(items, ['egg'], 'cut'), { ...T, moveWithin: true }));
    assert.equal(r.items.length, 1);
    assert.equal(r.items[0].components!.at(-1)!.id, 'egg');
    assert.equal(kcal(r.items), kcal(items));
  });

  it('inside one meal: an ingredient moves out to the meal or over to another dish', () => {
    const items = [salad(), plate()];
    const clip = clipOf(items, ['tomato'], 'cut');
    const out = must(pasteIntoMeal(items, clip, { ...T, moveWithin: true }));
    assert.deepEqual(out.items.map((i) => i.id), ['salad', 'plate', 'tomato']);
    assert.equal(kcal(out.items), kcal(items));
    const over = must(pasteIntoDishes(items, ['plate'], clip, { ...T, moveWithin: true }));
    assert.equal(over.items[0].components!.length, 2);
    assert.equal(over.items[1].components!.length, 3);
    assert.equal(kcal(over.items), kcal(items));
  });

  it('a dish is never pasted into itself', () => {
    const items = [plate()];
    assert.equal(dishPasteError(items[0], clipOf(items, ['plate'], 'cut'), true), 'SELF');
    assert.equal(dishPasteError(items[0], clipOf(items, ['rice'], 'cut'), true), 'SELF');
    assert.equal(dishPasteError(items[0], clipOf(items, ['plate']), false), null);
  });

  it('source removal keeps an item that was edited after the cut, and undo restores the rest', () => {
    const items = [food('egg', 50, 70), salad(), food('milk', 200, 120)];
    const clip = clipOf(items, ['egg', 'milk', 'tomato'], 'cut');
    const refs = clip.entries.map((e) => e.ref!);
    const edited = items.map((i) => (i.id === 'milk' ? food('milk', 300, 180) : i));
    const r = removeCutSources(edited, refs);
    assert.equal(r.removed, 2);
    assert.equal(r.changed, 1);
    assert.deepEqual(r.items.map((i) => i.id), ['salad', 'milk']);
    assert.deepEqual(restoreCutSources(removeCutSources(items, refs).items, items, refs), items);
  });
});

describe('meal clipboard: duplicate', () => {
  it('puts a twin right under each selected item or ingredient', () => {
    const items = [food('egg', 50, 70), salad()];
    const r = must(duplicateSelected(items, new Set(['egg', 'oil'])));
    assert.deepEqual(r.items.map((i) => i.name), ['egg', 'egg', 'salad']);
    assert.deepEqual(r.items[2].components!.map((c) => c.name), ['tomato', 'cucumber', 'oil', 'oil']);
    assert.equal(kcal(r.items), 140 + 121 + 88);
  });
});

describe('home-pot plates', () => {
  // raw pot 1000 g cooked down to 800 g; a 400 g plate holds half of each raw ingredient
  const pot = () =>
    computeYieldPortionDish({
      title: 'stew', cookedYieldGrams: 800, servingGrams: 400,
      rawIngredients: [food('meat', 600, 1200), food('carrot', 400, 160)],
    });

  it('an ingredient leaves with its raw weight, the plate loses its cooked share, calories are kept', () => {
    const p = pot();
    const r = extractComponentFromDish([p], p.id, 'carrot');
    assert.ok(r.ok);
    assert.equal(r.extracted.grams, 200);
    assert.equal(r.extracted.prepState, 'גולמי');
    assert.equal(r.extracted.potIngredient, undefined);
    assert.equal(r.items[0].grams, 240);
    assert.equal(kcal(r.items), p.macros.calories);
  });

  it('a plate saved before the ratio was stored behaves the same', () => {
    const { potCookedPerRawGram: _f, ...old } = pot();
    const legacy = { ...old, components: old.components!.map(({ potIngredient: _p, ...c }) => c) };
    const r = extractComponentFromDish([legacy], legacy.id, 'carrot');
    assert.ok(r.ok);
    assert.equal(r.items[0].grams, 240);
    const copy = must(pasteIntoMeal([], clipOf([legacy], [legacy.id]), T)).items[0];
    assert.equal(copy.grams, 400);
  });

  it('pasted food is an addition to the plate; the plate itself pastes with its cooked weight', () => {
    const p = pot();
    const r = must(pasteIntoDishes([p], [p.id], clipOf([food('egg', 50, 70)], ['egg']), T));
    assert.equal(r.items[0].grams, 450);
    const into = must(pasteIntoDishes([plate()], ['plate'], clipOf([p], [p.id]), T));
    assert.equal(into.items[0].components!.at(-1)!.grams, 400);
    assert.equal(into.items[0].grams, 670);
    assert.equal(into.items[0].components!.at(-1)!.recipeYieldGrams, undefined);
  });
});

describe('saved meals', () => {
  const preset = (extra: Partial<SavedMealPreset> = {}) =>
    ({
      id: 'p1', title: 'Lunch', items: [salad()], totalCalories: 1, totalProtein: 0, totalCarbs: 0, totalFat: 0,
      isFavorite: true, isPinned: true, useCount: 9, createdAt: '', photoDataUrl: 'data:photo', contextSummary: 'private',
      chat: [{ id: 'c' }], ...extra,
    }) as unknown as SavedMealPreset;

  it('to another library: the food only (no photo, chat, note, use count or id)', () => {
    const r = presetFromClipboard(clipboardFromPreset(preset(), 't1'), 't2');
    assert.ok(r.ok);
    assert.deepEqual(Object.keys(r.preset).sort(), ['items', 'presetKind', 'title']);
    assert.notEqual(r.preset.items[0].id, 'salad');
  });

  it('a home pot keeps its yield in a library and is refused in a diary until the plate weight is known', () => {
    const clip = clipboardFromPreset(preset({ recipeYieldGrams: 800 }), 't1');
    const r = presetFromClipboard(clip, 't2');
    assert.ok(r.ok);
    assert.equal(r.preset.recipeYieldGrams, 800);
    assert.deepEqual(pasteIntoMeal([], clip, T), { ok: false, error: 'POT_NEEDS_GRAMS' });
  });

  it('refuses what the server would silently cut', () => {
    const many = Array.from({ length: 36 }, (_, i) => food(`f${i}`, 1, 1));
    assert.deepEqual(presetFromClipboard(clipOf(many, many.map((m) => m.id)), 't1'), { ok: false, error: 'FULL' });
  });
});

describe('text for other apps', () => {
  it('lists the dish, its ingredients and the total', () => {
    const text = clipboardText([salad(), food('egg', 50, 70, { unitLabel: '1 יחידה' })], 'בוקר');
    assert.match(text, /^בוקר\n\nsalad · 210 גרם\n121 קק״ל/);
    assert.match(text, /• tomato · 100 גרם · 18 קק״ל/);
    assert.match(text, /egg · 50 גרם · 1 יחידה/);
    assert.match(text, /סה״כ: 191 קק״ל/);
  });
});

describe('meal clipboard: photos', () => {
  const target = { traineeId: 't1', date: '2026-01-02', mealSlotId: 'm2' };
  const cut = (photos: string[], ids = ['egg']): MealClipboard => ({ ...clipOf([food('egg', 50, 70)], ids, 'cut'), photos });

  it('a cut meal brings its photos after the ones already there, each photo once', () => {
    const res = pastePhotos(['x', 'a'], cut(['a', 'b', 'b']), 't1');
    assert.deepEqual([res.photos, res.added, res.left], [['x', 'a', 'b'], ['b'], 0]);
  });

  it('only photos that are on the saved target leave the source', () => {
    const clip = cut(['a', 'b']);
    const pasted = must(pasteIntoMeal([], clip, T));
    const move = buildMealMove(clip, target, pasted.pastedIds, pasted.items)!;
    assert.deepEqual(removeMovedPhotos(move, ['a', 'b', 'new'], ['a']), ['b', 'new']);
    assert.deepEqual(removeMovedPhotos(move, ['a', 'b'], []), ['a', 'b'], 'a target without them leaves the source alone');
    assert.equal(buildMealMove(clip, source, [], []), null, 'inside one meal nothing moves');
  });

  it('pasting again after a cut adds the food only; cut photos alone leave nothing to paste', () => {
    const again = clipAfterCut(cut(['a']))!;
    assert.equal(again.mode, 'copy');
    assert.deepEqual(pastePhotos([], again, 't1').added, []);
    assert.equal(clipAfterCut(cut(['a'], [])), null);
  });

  it('a full meal takes what fits; the rest is reported and stays', () => {
    const clip = cut(['a', 'b']);
    const res = pastePhotos(['1', '2', '3', '4', '5', '6', '7'], clip, 't1');
    assert.deepEqual([res.added, res.left], [['a'], 1]);
    assert.match(photosLeftText(res), /תמונה אחת לא הועברה/);
    const move = buildMealMove(clip, target, [], [])!;
    assert.deepEqual(removeMovedPhotos(move, ['a', 'b'], res.photos), ['b']);
  });

  it('photos never reach another trainee', () => {
    const res = pastePhotos([], cut(['a']), 't2');
    assert.deepEqual([res.added, res.otherTrainee], [[], true]);
    assert.equal(photoOnlyPasteError(cut(['a'], []), res, false), 'PHOTOS_OTHER_TRAINEE');
  });

  it('photos without food can be pasted, and say why when they cannot', () => {
    const clip = cut(['a'], []);
    const items = [food('bread', 50, 120)];
    assert.equal(must(pasteIntoMeal(items, clip, T)).items, items);
    assert.equal(clipboardTitle(clip.entries, 1), 'תמונה');
    assert.equal(photoOnlyPasteError(clip, pastePhotos([], clip, 't1'), true), null);
    assert.equal(photoOnlyPasteError(clip, pastePhotos(['a'], clip, 't1'), false), 'PHOTOS_EXIST');
    assert.equal(photoOnlyPasteError(clip, pastePhotos(['a'], clip, 't1'), true), null, 'a move still empties the source');
    assert.equal(photoOnlyPasteError(clip, pastePhotos([...'12345678'], clip, 't1'), true), 'PHOTOS_FULL');
  });

  it('undo puts a moved photo back in its place', () => {
    assert.deepEqual(restoreMovedPhotos(['b', 'new'], ['a', 'b', 'c'], ['a', 'c']), ['a', 'b', 'c', 'new']);
    assert.deepEqual(restoreMovedPhotos([], ['a', 'b'], ['a']), ['a'], 'one deleted meanwhile stays deleted');
  });
});
