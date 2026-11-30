import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { applyWeighIn, getWeightForDate } from '../weightHistory';

describe('weightHistory', () => {
  const base = [
    { date: 'התחלה', weight: 80 },
    { date: '2026-11-20', weight: 79 },
    { date: '2026-11-22', weight: 78 },
  ];

  it('reads the weigh-in of an exact date, undefined when missing', () => {
    assert.equal(getWeightForDate(base, '2026-11-20'), 79);
    assert.equal(getWeightForDate(base, '2026-11-21'), undefined);
  });

  it('re-saving a date replaces it (no duplicates) and updates current weight when latest', () => {
    const r = applyWeighIn(base, 78, '2026-11-22', 77.4);
    assert.equal(r.weightHistory.filter((w) => w.date === '2026-11-22').length, 1);
    assert.equal(getWeightForDate(r.weightHistory, '2026-11-22'), 77.4);
    assert.equal(r.currentWeight, 77.4);
  });

  it('editing a past day keeps the current weight', () => {
    const r = applyWeighIn(base, 78, '2026-11-20', 79.5);
    assert.equal(getWeightForDate(r.weightHistory, '2026-11-20'), 79.5);
    assert.equal(r.currentWeight, 78);
  });

  it('a new later day becomes the current weight', () => {
    assert.equal(applyWeighIn(base, 78, '2026-11-25', 77).currentWeight, 77);
  });
});
