import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  addItemsToLoggedFoodIndex,
  buildLoggedFoodIndex,
  loggedFoodRowsFromLogs,
  parseLoggedFoodIndex,
  searchLoggedFoods,
  LOGGED_FOODS_MAX,
} from '@/lib/loggedFoodIndex';

import { item, loggedFoodsFixtureLogs as logs } from './fixtures/loggedFoodsFixture';

describe('loggedFoodRowsFromLogs: what counts as a logged food', () => {
  const rows = loggedFoodRowsFromLogs(logs);
  const names = rows.map((r) => r.name).sort();

  it('reads only dated days and only meals.*.items with their components', () => {
    for (const bad of ['לא ביומן', 'גם לא', 'פריט שנמחק', 'הצעה שלא התקבלה', 'המאמן מחק', 'מצוטט']) {
      assert.ok(!names.includes(bad), `${bad} must not be listed`);
    }
    for (const good of ['ביצה קשה', 'לחם מלא', 'שקשוקה', 'ביצה', 'רוטב עגבניות', 'שמן זית', 'אורז לבן', 'מספרים כטקסט']) {
      assert.ok(names.includes(good), `${good} must be listed`);
    }
  });

  it('skips unusable items: no name, only digits, 0 g, impossible or broken values', () => {
    for (const bad of ['', '123', 'אפס גרם', 'קלוריות בלתי אפשריות', 'מאקרו שבור', 'חלבון כבד מהפריט']) {
      assert.ok(!names.includes(bad), `${bad || '(empty)'} must be skipped`);
    }
  });

  it('groups the same name (spaces ignored), counts uses and keeps the latest values', () => {
    const egg = rows.filter((r) => r.name === 'ביצה קשה');
    assert.equal(egg.length, 1);
    assert.equal(egg[0].uses, 2);
    assert.equal(egg[0].lastDate, '2026-03-10');
    assert.equal(egg[0].grams, 120);
  });

  it('derives per-100 g values from macros when per100g is missing, and marks components with their dish', () => {
    const rice = rows.find((r) => r.name === 'אורז לבן')!;
    assert.equal(rice.calories, 150);
    assert.equal(rice.carbs, 32);
    assert.equal(rows.find((r) => r.name === 'שמן זית')!.parentName, 'שקשוקה');
    assert.equal(rows.find((r) => r.name === 'שקשוקה')!.parentName, null);
    assert.equal(rows.find((r) => r.name === 'מספרים כטקסט')!.grams, 50);
  });

  it('survives garbage input', () => {
    assert.deepEqual(loggedFoodRowsFromLogs(null), []);
    assert.deepEqual(loggedFoodRowsFromLogs({ '2026-01-01': null, '2026-01-02': { meals: 'x' }, '2026-01-03': { meals: { a: { items: 'no' } } } }), []);
  });
});

describe('buildLoggedFoodIndex', () => {
  it('merges spellings that normalize the same (final letters, punctuation) and sorts newest first', () => {
    const idx = buildLoggedFoodIndex([
      { name: 'עוף בתנור.', catalogId: null, uses: 2, lastDate: '2026-02-01', grams: 150, calories: 190, protein: 25, carbs: 0, fat: 9, unitLabel: '', source: 'manual', parentName: null },
      { name: 'עוף בתנור', catalogId: null, uses: 3, lastDate: '2026-04-01', grams: 200, calories: 200, protein: 26, carbs: 0, fat: 10, unitLabel: '', source: 'ai-text', parentName: null },
      { name: 'יוגורט', catalogId: 'cat-1', uses: 1, lastDate: '2026-05-01', grams: 150, calories: 60, protein: 10, carbs: 4, fat: 0, unitLabel: '', source: 'ai-photo', parentName: null },
      { name: 'יוגורט 0%', catalogId: 'cat-1', uses: 1, lastDate: '2026-03-01', grams: 200, calories: 60, protein: 10, carbs: 4, fat: 0, unitLabel: '', source: 'ai-photo', parentName: null },
    ]);
    assert.equal(idx.length, 2);
    assert.equal(idx[0].k, 'c:cat-1');
    assert.equal(idx[0].c, 2);
    assert.equal(idx[0].n, 'יוגורט');
    const chicken = idx[1];
    assert.equal(chicken.c, 5);
    assert.equal(chicken.g, 200);
    assert.equal(chicken.n, 'עוף בתנור');
  });

  it('drops malformed rows instead of failing and caps the list', () => {
    const rows = [
      null,
      'x',
      { name: 'בלי תאריך', grams: 100, calories: 1 },
      { name: 'יותר מדי', lastDate: '2026-01-01', grams: 100, calories: 2000, protein: 0, carbs: 0, fat: 0 },
      ...Array.from({ length: LOGGED_FOODS_MAX + 50 }, (_, i) => ({ name: `מזון ${i}`, lastDate: '2026-01-01', grams: 100, calories: 100, protein: 1, carbs: 1, fat: 1, uses: 1 })),
    ];
    const idx = buildLoggedFoodIndex(rows as unknown[]);
    assert.equal(idx.length, LOGGED_FOODS_MAX);
    assert.ok(!idx.some((e) => e.n === 'יותר מדי' || e.n === 'בלי תאריך'));
  });
});

describe('addItemsToLoggedFoodIndex', () => {
  it('adds new foods and bumps known ones (components too)', () => {
    const base = buildLoggedFoodIndex(loggedFoodRowsFromLogs(logs));
    const next = addItemsToLoggedFoodIndex(base, '2026-06-01', [
      item('ביצה קשה', 55, 155),
      item('סלט', 200, 40, { components: [item('מלפפון', 100, 15)] }),
    ]);
    const egg = next.find((e) => e.n === 'ביצה קשה')!;
    assert.equal(egg.c, 3);
    assert.equal(egg.d, '2026-06-01');
    assert.equal(egg.g, 55);
    assert.ok(next.some((e) => e.n === 'מלפפון' && e.pn === 'סלט'));
    assert.equal(next[0].d, '2026-06-01');
    assert.equal(addItemsToLoggedFoodIndex(base, 'bad-date', [item('x', 1, 1)]), base);
  });
});

describe('parseLoggedFoodIndex and searchLoggedFoods', () => {
  const idx = buildLoggedFoodIndex(loggedFoodRowsFromLogs(logs));

  it('a cached list round-trips; junk entries are dropped', () => {
    assert.deepEqual(parseLoggedFoodIndex(JSON.parse(JSON.stringify(idx))), idx);
    assert.deepEqual(parseLoggedFoodIndex({}), []);
    assert.equal(parseLoggedFoodIndex([{ k: 'n:x', n: 'x', c: 1, d: '2026-01-01', g: 1, m: [1, 2, 3] }, null]).length, 0);
  });

  it('finds by stem and prefix, best match first', () => {
    assert.deepEqual(searchLoggedFoods(idx, 'ביצה').map((e) => e.n).slice(0, 2), ['ביצה', 'ביצה קשה']);
    assert.ok(searchLoggedFoods(idx, 'ביצים').some((e) => e.n === 'ביצה קשה'));
    assert.ok(searchLoggedFoods(idx, 'שקשו').some((e) => e.n === 'שקשוקה'));
    assert.ok(searchLoggedFoods(idx, 'שמן').some((e) => e.n === 'שמן זית'));
    assert.deepEqual(searchLoggedFoods(idx, 'א'), []);
    assert.deepEqual(searchLoggedFoods(idx, 'פיצה'), []);
  });
});
