import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import type { LoggedFoodItem, MealHistoryEntry } from '@/types/nutrition';
import { goesAlong } from '../mealUploads';
import { noteAfterMove, pasteNote, type MealClipboard, type MealMove } from '../mealClipboard';
import { keepPhotoMetas, photoLabelFields, photoLabelsOf } from '../mealHistory';

const food = (id: string, parts: string[] = []): LoggedFoodItem =>
  ({ id, name: id, grams: 100, quantity: 1, unitLabel: '', macros: { calories: 1, protein: 0, carbs: 0, fat: 0 }, source: 'ai-photo', ...(parts.length ? { components: parts.map((p) => food(p)) } : {}) }) as unknown as LoggedFoodItem;

let n = 0;
const scan = (added: LoggedFoodItem[], photos: string[], prompt = '', over: Record<string, unknown> = {}): MealHistoryEntry => {
  n += 1;
  const { kind = 'ai_analyze', removed = [], mode = 'analyze', jobId, ...rest } = over as { kind?: string; removed?: string[]; mode?: string; jobId?: string };
  return {
    id: `ev${n}`,
    timestamp: `2026-01-01T08:${String(n).padStart(2, '0')}:00.000Z`,
    kind,
    itemsSnapshot: added,
    itemChanges: [
      ...added.map((i) => ({ itemId: i.id, name: i.name, changeKind: 'added' })),
      ...removed.map((id) => ({ itemId: id, name: id, changeKind: 'removed' })),
    ],
    aiDetail: { mode, prompt, jobId, photos: photos.map((hash) => ({ hash, angle: 'unset' })) },
    ...rest,
  } as unknown as MealHistoryEntry;
};
const store = { h1: 'p1', h2: 'p2', h3: 'p3' };
const ids = (...x: string[]) => new Set(x);

describe('what goes along with picked food', () => {
  const salad = food('salad', ['tomato', 'oil']);
  const rice = food('rice');
  const egg = food('egg');
  const meal = { photoStore: store, history: [scan([egg], ['h2'], 'ביצה'), scan([salad, rice], ['h1'], 'סלט ואורז')].reverse() };
  const cur = { items: [salad, rice, egg], photos: ['p1', 'p2', 'p3'], note: 'ביצה' };

  it('the whole meal takes every photo and the description, also without history', () => {
    assert.deepEqual(goesAlong(meal, cur, ids('salad', 'rice', 'egg')), { photos: ['p1', 'p2', 'p3'], note: 'ביצה' });
    assert.deepEqual(goesAlong(undefined, cur, ids('salad', 'rice', 'egg')), { photos: ['p1', 'p2', 'p3'], note: 'ביצה' });
    assert.deepEqual(goesAlong(undefined, cur, ids('egg')), { photos: [], note: undefined });
  });

  it('a photo joins only with all the food of its upload, down to the ingredients', () => {
    assert.deepEqual(goesAlong(meal, cur, ids('salad', 'rice')).photos, ['p1']);
    assert.deepEqual(goesAlong(meal, cur, ids('salad')).photos, []);
    assert.deepEqual(goesAlong(meal, cur, ids('tomato', 'oil', 'rice')).photos, ['p1']);
    assert.deepEqual(goesAlong(meal, cur, ids('tomato', 'rice')).photos, []);
    assert.deepEqual(goesAlong(meal, cur, new Set()), { photos: [] });
  });

  it('the description goes only with the food it describes', () => {
    assert.equal(goesAlong(meal, cur, ids('egg')).note, 'ביצה');
    assert.equal(goesAlong(meal, cur, ids('salad', 'rice')).note, undefined);
    assert.equal(goesAlong(meal, { ...cur, note: 'נערך ידנית' }, ids('egg')).note, undefined);
  });

  it('food that was deleted from the meal does not hold the photo back', () => {
    assert.deepEqual(goesAlong(meal, { ...cur, items: [salad, egg] }, ids('salad')).photos, ['p1']);
  });

  it('a photo used in two uploads needs the food of both', () => {
    const twice = { photoStore: store, history: [scan([rice], ['h1', 'h2']), scan([egg], ['h1'])].reverse() };
    const c = { items: [rice, egg, salad], photos: ['p1', 'p2'] };
    assert.deepEqual(goesAlong(twice, c, ids('rice')).photos, ['p2']);
    assert.deepEqual(goesAlong(twice, c, ids('rice', 'egg')).photos, ['p1', 'p2']);
  });

  it('a correction that replaces items keeps the link; its new photo belongs to the food it changed', () => {
    const fixed = food('rice2');
    const history = [
      scan([rice], ['h1']),
      scan([egg], ['h2']),
      scan([fixed], ['h1', 'h2', 'h3'], 'זה אורז מלא', { kind: 'ai_adjust', mode: 'adjust', removed: ['rice'] }),
    ].reverse();
    const c = { items: [fixed, egg], photos: ['p1', 'p2', 'p3'] };
    assert.deepEqual(goesAlong({ photoStore: store, history }, c, ids('rice2')).photos, ['p1', 'p3']);
    assert.deepEqual(goesAlong({ photoStore: store, history }, c, ids('egg')).photos, ['p2']);
  });
});

describe('description and label marks on the way', () => {
  const clip = { mode: 'cut', traineeId: 't', title: '', entries: [], note: 'סלט' } as MealClipboard;
  it('is added after an existing description, once, and never cut short', () => {
    assert.deepEqual(pasteNote('', clip, 't'), { note: 'סלט', left: false });
    assert.deepEqual(pasteNote('ביצה', clip, 't'), { note: 'ביצה\nסלט', left: false });
    assert.deepEqual(pasteNote('ביצה\nסלט', clip, 't'), { note: 'ביצה\nסלט', left: false });
    assert.deepEqual(pasteNote('x'.repeat(498), clip, 't'), { note: 'x'.repeat(498), left: true });
    assert.deepEqual(pasteNote('ביצה', clip, 'other'), { note: 'ביצה', left: false });
  });
  it('leaves the source only when it is on the target and was not edited since', () => {
    const move = { note: 'סלט' } as MealMove;
    assert.equal(noteAfterMove(move, 'סלט', 'ביצה\nסלט'), '');
    assert.equal(noteAfterMove(move, 'סלט', 'ביצה'), 'סלט');
    assert.equal(noteAfterMove(move, 'סלט גדול', 'סלט'), 'סלט גדול');
    assert.equal(noteAfterMove({} as MealMove, 'סלט', 'סלט'), 'סלט');
  });
  it('a nutrition label stays a label in the target, next to the labels already there', () => {
    const source = { photoStore: { a: 'p1', b: 'p2' }, photoMetas: [{ hash: 'a', angle: 'label' as const, labelProductName: 'לחם' }, { hash: 'b', angle: 'unset' as const }] };
    const labels = photoLabelsOf(source, ['p1', 'p2']);
    assert.deepEqual(labels, [{ dataUrl: 'p1', angle: 'label', labelProductName: 'לחם' }]);
    const target = { photoStore: { z: 'p9' }, photoMetas: [{ hash: 'z', angle: 'label' as const }] };
    const merged = { ...target, ...photoLabelFields(target, labels) };
    assert.deepEqual(photoLabelsOf(merged, ['p9', 'p1']).map((l) => [l.dataUrl, l.labelProductName]), [['p9', undefined], ['p1', 'לחם']]);
    assert.deepEqual(photoLabelFields(target, []), {});
    assert.deepEqual(keepPhotoMetas(target.photoMetas, []), target.photoMetas);
  });
});
