import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { getResolvedTraineeDateRange, isDateActiveForTrainee, mergeTraineeActiveDateRange } from '@/lib/dateUtils';
import type { TraineeActiveDateRange, TraineeProfile } from '@/types/nutrition';

const TODAY = '2026-12-19';
const trainee = (activeDateRange: TraineeActiveDateRange, logs: TraineeProfile['logs'] = {}) =>
  ({ activeDateRange, logs, observationDates: [] }) as unknown as TraineeProfile;

describe('start date in the trainee date window', () => {
  it('open past: the start date is the floor', () => {
    const t = trainee({ startDate: '2026-11-01' });
    assert.equal(getResolvedTraineeDateRange(t, TODAY).minIso, '2026-11-01');
    assert.equal(isDateActiveForTrainee('2026-11-01', t, TODAY), true);
    assert.equal(isDateActiveForTrainee('2026-10-31', t, TODAY), false);
  });

  it('a coach limit narrows a start date, but never widens it', () => {
    // limit 7 days back (2026-12-12) is later than the start date: the limit wins
    assert.equal(getResolvedTraineeDateRange(trainee({ startDate: '2026-11-01', limitPast: true, pastDays: 7 }), TODAY).minIso, '2026-12-12');
    // start date later than the limit: the start date wins (it used to be the only bound either way)
    assert.equal(getResolvedTraineeDateRange(trainee({ startDate: '2026-12-15', limitPast: true, pastDays: 7 }), TODAY).minIso, '2026-12-15');
  });

  it('a day before the start date that already has meals stays open (fixes to logged days)', () => {
    const t = trainee({ startDate: '2026-11-01' }, { '2026-10-20': { meals: { m1: { items: [] } } } } as unknown as TraineeProfile['logs']);
    assert.equal(isDateActiveForTrainee('2026-10-20', t, TODAY), true);
  });

  it('no start date and no limit: no lower bound', () => {
    assert.equal(getResolvedTraineeDateRange(trainee({}), TODAY).minIso, '');
  });
});

describe('mergeTraineeActiveDateRange', () => {
  const prev: TraineeActiveDateRange = { limitPast: false, pastDays: 1, futureDays: 0, startDate: '2026-11-01', endDate: '2027-01-01' };

  it('keeps stored dates when the edit leaves them out', () => {
    const out = mergeTraineeActiveDateRange(prev, { limitPast: true, pastDays: 7, futureDays: 0 }, TODAY);
    assert.ok('range' in out);
    assert.deepEqual(out.range, { limitPast: true, pastDays: 7, futureDays: 0, startDate: '2026-11-01', endDate: '2027-01-01' });
  });

  it('clears on an explicit empty value or null', () => {
    const a = mergeTraineeActiveDateRange(prev, { startDate: '' }, TODAY);
    const b = mergeTraineeActiveDateRange(prev, { startDate: null, endDate: null }, TODAY);
    assert.ok('range' in a && 'range' in b);
    assert.equal(a.range.startDate, undefined);
    assert.equal(a.range.endDate, '2027-01-01');
    assert.equal(b.range.startDate, undefined);
    assert.equal(b.range.endDate, undefined);
  });

  it('keeps fields the edit leaves out (limit flag and days)', () => {
    const out = mergeTraineeActiveDateRange({ limitPast: true, pastDays: 5, futureDays: 3 }, { startDate: '2026-12-01' }, TODAY);
    assert.ok('range' in out);
    assert.deepEqual(out.range, { limitPast: true, pastDays: 5, futureDays: 3, startDate: '2026-12-01' });
  });

  it('refuses a future or malformed start date, and a non-object', () => {
    assert.ok('error' in mergeTraineeActiveDateRange(prev, { startDate: '2026-12-20' }, TODAY));
    assert.ok('error' in mergeTraineeActiveDateRange(prev, { startDate: '19/12/2026' }, TODAY));
    assert.ok('error' in mergeTraineeActiveDateRange(prev, null, TODAY));
  });

  it('today is a valid start date', () => {
    const out = mergeTraineeActiveDateRange(undefined, { startDate: TODAY }, TODAY);
    assert.ok('range' in out);
    assert.equal(out.range.startDate, TODAY);
  });
});
