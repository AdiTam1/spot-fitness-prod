import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { buildMealExportChunk } from '../mealExport';

describe('scripts/export-meals.mjs row mapping', () => {
  it('maps a raw trainees row to a profile the export library accepts, anonymized by default', async () => {
    const { rowToTrainee, TRAINEE_COLUMNS } = await import('../../../scripts/export-meals.mjs');
    assert.ok(!/\*/.test(TRAINEE_COLUMNS), 'explicit columns, never select(*)');
    assert.ok(!/password|session|fcm|push/i.test(TRAINEE_COLUMNS), 'no secrets/tokens selected');
    const t = rowToTrainee({
      id: 'u1', name: 'שם', email: 'e@x.y', phone: '050', goal: 'g', current_weight: '70', target_weight: 65,
      workout_template: { id: 'w', name: 'w', description: '', dayType: 'workout', tolerancePercent: 10, meals: [] },
      rest_template: null, weight_history: null, weekly_check_ins: undefined,
      logs: { '2026-11-02': { date: '2026-11-02', dayType: 'workout', waterCups: 0, waterGoal: 8, meals: {
        a: { mealSlotId: 'a', updatedAt: '2026-11-02T10:00:00Z', items: [{ id: '1', name: 'x', unitLabel: 'u', quantity: 1, grams: 100, source: 'manual', macros: { calories: 0, protein: 0, carbs: 0, fat: 0 } }] } } } },
    });
    const c = buildMealExportChunk(t as never, '2026-11-01', '2026-11-30', { mode: 'admin', anonymize: true, includeAi: true });
    assert.equal(c.days[0].meals[0].flags?.[0].code, 'ZERO_KCAL');
    assert.ok(!JSON.stringify(c).includes('e@x.y'));
  });
});
