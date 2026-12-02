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

describe('weightHistory ordering (N3)', () => {
  it('a back-filled day is inserted in date order, not appended', () => {
    const history = [
      { date: '2026-11-01', weight: 80 },
      { date: '2026-11-10', weight: 79 },
    ];
    const r = applyWeighIn(history, 79, '2026-11-05', 80.5);
    assert.deepEqual(r.weightHistory.map((w) => w.date), ['2026-11-01', '2026-11-05', '2026-11-10']);
    assert.equal(r.currentWeight, 79, 'correcting a past day does not move the current weight');
  });

  it('re-saving the first date keeps it first', () => {
    const history = [
      { date: '2026-11-01', weight: 80 },
      { date: '2026-11-10', weight: 79 },
    ];
    const r = applyWeighIn(history, 79, '2026-11-01', 80.2);
    assert.deepEqual(r.weightHistory[0], { date: '2026-11-01', weight: 80.2 });
  });

  it('keeps the start label and non-ISO entries where they are', () => {
    const history = [
      { date: 'התחלה', weight: 82 },
      { date: '2026-11-10', weight: 79 },
      { date: '2026-11-01T10:20:00.000Z', weight: 81 },
      { date: '2026-11-20', weight: 78 },
    ];
    const r = applyWeighIn(history, 78, '2026-11-05', 80);
    assert.equal(r.weightHistory[0].date, 'התחלה');
    assert.equal(r.weightHistory[2].date, '2026-11-01T10:20:00.000Z');
    assert.deepEqual(
      r.weightHistory.filter((w) => /^\d{4}-\d{2}-\d{2}$/.test(w.date)).map((w) => w.date),
      ['2026-11-05', '2026-11-10', '2026-11-20']
    );
  });
});
