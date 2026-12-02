import test from 'node:test';
import assert from 'node:assert/strict';
import { adoptServerMealState } from '@/lib/mealHistory';
import type { LoggedFoodItem } from '@/types/nutrition';

const item = (id: string, kcal = 100): LoggedFoodItem =>
  ({
    id,
    name: id,
    grams: 100,
    quantity: 1,
    macros: { calories: kcal, protein: 1, carbs: 1, fat: 1 },
  }) as unknown as LoggedFoodItem;

test('adoptServerMealState replaces the draft with the server items (never merges)', () => {
  const server = { items: [item('a1'), item('a2')], mealTime: '08:30' };
  const adopted = adoptServerMealState(server, '07:00');
  assert.deepEqual(
    adopted.items.map((i) => i.id),
    ['a1', 'a2']
  );
  assert.equal(adopted.mealTime, '08:30');
  assert.notEqual(adopted.items, server.items, 'must be a fresh array for React state');
});

test('adoptServerMealState falls back to the slot time hint and tolerates a missing meal', () => {
  assert.equal(adoptServerMealState({ items: [], mealTime: undefined }, '07:00').mealTime, '07:00');
  assert.deepEqual(adoptServerMealState(undefined, '').items, []);
  assert.deepEqual(adoptServerMealState(null, '12:00'), { items: [], mealTime: '12:00' });
});

import { buildReportHtml } from '@/lib/mealExportHtml';
import { buildMealExportChunk } from '@/lib/mealExport';

const evil = '<img src=x onerror=alert(1)>';
const reportBase = {
  trainee: { anonymized: false, ref: 'T1', name: 'n' },
  days: [],
  weighIns: [],
  measurements: [],
  fieldNotes: { micronutrients: '' },
  timeDisclaimer: '',
  range: { from: '2026-12-01', to: '2026-12-02' },
} as never;

test('HTML report escapes trainee-controlled check-in and weigh-in values', () => {
  const html = buildReportHtml({
    ...(reportBase as object),
    weeklyCheckIns: [{ date: `2026-12-01${evil}`, weightKg: 80, energy: evil, hunger: evil, sleep: evil }],
    weighIns: [{ date: `2026-12-01${evil}`, weightKg: 80 }],
  } as never);
  assert.ok(!html.includes(evil), 'raw payload must not appear');
  assert.ok(html.includes('&lt;img'));
});

test('HTML report still prints normal check-ins unchanged', () => {
  const html = buildReportHtml({
    ...(reportBase as object),
    weeklyCheckIns: [{ date: '2026-12-01', weightKg: 80, energy: 4, hunger: 3, sleep: 5, note: 'ok' }],
  } as never);
  assert.ok(html.includes('01/12/2026'));
  assert.ok(html.includes('4/5') && html.includes('3/5') && html.includes('5/5'));
});

test('export chunk coerces check-in ratings to numbers', () => {
  const chunk = buildMealExportChunk(
    {
      id: 'tr-1',
      name: 'x',
      logs: {},
      weightHistory: [],
      weeklyCheckIns: [{ id: 'c', date: '2026-12-01', weightKg: 80, energyLevel: evil, hungerLevel: 3, sleepQuality: 4 }],
    } as never,
    '2026-12-01',
    '2026-12-02',
    { mode: 'admin', anonymize: false, includeAi: false } as never
  );
  assert.equal(chunk.weeklyCheckIns?.[0].energy, 0);
  assert.equal(chunk.weeklyCheckIns?.[0].hunger, 3);
});
