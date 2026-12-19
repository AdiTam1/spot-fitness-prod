import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { NutritionTemplate, TraineeProfile } from '@/types/nutrition';
import {
  applyTargetHistory,
  livePlanStartDate,
  mergeKnownTargetVersions,
  normalizeTargetEffectiveFrom,
  targetHistorySignature,
  targetVersionForDate,
  sanitizeTargetHistory,
  traineePlanForDate,
  trimTargetHistoryFrom,
  MAX_TARGET_VERSIONS,
  type TargetVersion,
} from '@/lib/targetHistory';
import { getActiveTraineeTemplate } from '@/lib/mealSlots';

const tpl = (cal: number, extra: Partial<NutritionTemplate> = {}, slots?: Array<[string, number]>): NutritionTemplate => ({
  id: 'plan-1',
  name: 'תוכנית',
  description: '',
  dayType: 'workout',
  tolerancePercent: 10,
  meals: (slots || [['breakfast', cal], ['lunch', cal]]).map(([id, c]) => ({
    id,
    name: id === 'breakfast' ? 'ארוחת בוקר' : id === 'lunch' ? 'ארוחת צהריים' : id,
    targets: { calories: c, protein: 20, carbs: 30, fat: 10 },
    recommendedOptions: [`option-${id}`],
  })),
  ...extra,
});

type T = {
  enableWorkoutRestSplit?: boolean;
  workoutTemplate: NutritionTemplate;
  restTemplate: NutritionTemplate;
  tolerancePercent: number;
  targetHistory?: TargetVersion[];
  logs?: TraineeProfile['logs'];
};
/** A meal item logged on every day of 2024-12-01 .. 2026-12-18 (every old plan was used). */
const everyDayLogs = (() => {
  const out: Record<string, unknown> = {};
  const d = new Date('2024-12-01T12:00:00Z');
  while (d.toISOString().slice(0, 10) <= '2026-12-18') {
    const key = d.toISOString().slice(0, 10);
    out[key] = { date: key, meals: { breakfast: { items: [{ id: 'x' }] } } };
    d.setUTCDate(d.getUTCDate() + 1);
  }
  return out as TraineeProfile['logs'];
})();
const trainee = (cal: number, history?: TargetVersion[]): T => ({
  enableWorkoutRestSplit: false,
  workoutTemplate: tpl(cal),
  restTemplate: tpl(cal, { dayType: 'rest' }),
  tolerancePercent: 10,
  logs: everyDayLogs,
  ...(history ? { targetHistory: history } : {}),
});
const withCal = (t: T, cal: number): T => ({
  ...t,
  workoutTemplate: tpl(cal),
  restTemplate: tpl(cal, { dayType: 'rest' }),
});
const dayCal = (t: T, date: string) =>
  getActiveTraineeTemplate(t, 'workout', date).meals.reduce((a, m) => a + m.targets.calories, 0);

const TODAY = '2026-12-19';

describe('applyTargetHistory', () => {
  it('a change from today keeps every past day on the old plan', () => {
    const prev = trainee(500);
    const next = applyTargetHistory(prev, withCal(prev, 400), undefined, TODAY);
    assert.equal(next.targetHistory?.length, 1);
    assert.equal(next.targetHistory?.[0].until, '2026-12-18');
    assert.equal(dayCal(next, '2026-12-18'), 1000);
    assert.equal(dayCal(next, '2025-01-01'), 1000);
    assert.equal(dayCal(next, TODAY), 800);
    assert.equal(dayCal(next, '2027-01-05'), 800);
    assert.equal(livePlanStartDate(next), TODAY);
    // the diary itself is never touched: same logs object
    assert.equal(next.logs, prev.logs);
    assert.equal(applyTargetHistory(prev, withCal(prev, 300), 'all', TODAY).logs, prev.logs);
  });

  it('returns the same object when targets did not change (names alone do not count)', () => {
    const prev = trainee(500);
    const renamed = { ...prev, workoutTemplate: { ...prev.workoutTemplate, name: 'חדש' } };
    assert.equal(applyTargetHistory(prev, renamed, undefined, TODAY), renamed);
  });

  it('two changes on the same day keep one version (the intermediate plan is dropped)', () => {
    const a = trainee(500);
    const b = applyTargetHistory(a, withCal(a, 400), undefined, TODAY);
    const c = applyTargetHistory(b, withCal(b, 300), undefined, TODAY);
    assert.equal(c.targetHistory?.length, 1);
    assert.equal(dayCal(c, '2026-12-18'), 1000);
    assert.equal(dayCal(c, TODAY), 600);
  });

  it('a back-dated change replaces the versions it overlaps and cuts the one before', () => {
    const a = trainee(500);
    const b = applyTargetHistory(a, withCal(a, 400), '2026-12-10', TODAY); // 500 until 12-09
    const c = applyTargetHistory(b, withCal(b, 300), '2026-12-15', TODAY); // 400 on 12-10..12-14
    assert.equal(dayCal(c, '2026-12-12'), 800);
    const d = applyTargetHistory(c, withCal(c, 250), '2026-12-05', TODAY);
    assert.equal(dayCal(d, '2026-12-04'), 1000);
    assert.equal(dayCal(d, '2026-12-05'), 500);
    assert.equal(dayCal(d, '2026-12-12'), 500);
    assert.equal(dayCal(d, TODAY), 500);
    assert.deepEqual(d.targetHistory?.map((v) => v.until), ['2026-12-04']);
  });

  it('a future effective date keeps today on the current plan', () => {
    const a = trainee(500);
    const b = applyTargetHistory(a, withCal(a, 400), '2026-12-21', TODAY);
    assert.equal(dayCal(b, TODAY), 1000);
    assert.equal(dayCal(b, '2026-12-20'), 1000);
    assert.equal(dayCal(b, '2026-12-21'), 800);
    assert.equal(livePlanStartDate(b), '2026-12-21');
    // overriding it from today drops the pending plan
    const c = applyTargetHistory(b, withCal(b, 300), TODAY, TODAY);
    assert.equal(dayCal(c, '2026-12-18'), 1000);
    assert.equal(dayCal(c, TODAY), 600);
    assert.deepEqual(c.targetHistory?.map((v) => v.until), ['2026-12-18']);
  });

  it("'all' clears the history: the new plan covers every day", () => {
    const a = trainee(500);
    const b = applyTargetHistory(a, withCal(a, 400), undefined, TODAY);
    const c = applyTargetHistory(b, withCal(b, 300), 'all', TODAY);
    assert.deepEqual(c.targetHistory, []);
    assert.equal(dayCal(c, '2025-01-01'), 600);
  });

  it('an empty placeholder plan is not kept as history', () => {
    const a: T = { ...trainee(0), workoutTemplate: tpl(0, {}, []), restTemplate: tpl(0, { dayType: 'rest' }, []) };
    const b = applyTargetHistory(a, withCal(a, 400), undefined, TODAY);
    assert.equal(b.targetHistory, undefined);
    assert.equal(dayCal(b, '2026-12-01'), 800);
  });

  it('keeps removed slots, the split and the tolerance of the past', () => {
    const a: T = {
      ...trainee(500),
      enableWorkoutRestSplit: true,
      tolerancePercent: 15,
      restTemplate: tpl(0, { dayType: 'rest' }, [['rest-meal', 700]]),
    };
    const next: T = { ...a, enableWorkoutRestSplit: false, tolerancePercent: 5, workoutTemplate: tpl(0, {}, [['lunch', 900]]) };
    const b = applyTargetHistory(a, next, undefined, TODAY);
    const past = traineePlanForDate(b, '2026-12-01');
    assert.equal(past.enableWorkoutRestSplit, true);
    assert.equal(past.tolerancePercent, 15);
    assert.deepEqual(getActiveTraineeTemplate(b, 'workout', '2026-12-01').meals.map((m) => m.id), ['breakfast', 'lunch']);
    assert.deepEqual(getActiveTraineeTemplate(b, 'rest', '2026-12-01').meals.map((m) => m.id), ['rest-meal']);
    assert.deepEqual(getActiveTraineeTemplate(b, 'rest', TODAY).meals.map((m) => m.id), ['lunch']);
    // recommendations come from the live slot with the same id
    assert.deepEqual(getActiveTraineeTemplate(b, 'workout', '2026-12-01').meals[1].recommendedOptions, ['option-lunch']);
    assert.equal(traineePlanForDate(b, TODAY), b);
  });

  it('a plan no logged day used is not kept (a new trainee whose default plan is replaced)', () => {
    const fresh: T = { ...trainee(500), logs: {} };
    const b = applyTargetHistory(fresh, withCal(fresh, 400), undefined, TODAY);
    assert.equal(b.targetHistory, undefined);
    assert.equal(dayCal(b, '2026-12-01'), 800);
    // once a plan was used, a coach's dated plan is kept even over days without logs
    const oldLogsOnly: T = { ...trainee(500), logs: { '2026-11-01': everyDayLogs!['2026-11-01'] } };
    const c = applyTargetHistory(oldLogsOnly, withCal(oldLogsOnly, 400), '2026-11-10', TODAY);
    assert.deepEqual(c.targetHistory?.map((v) => v.until), ['2026-11-09']);
    const d = applyTargetHistory(c, withCal(c, 300), TODAY, TODAY);
    assert.deepEqual(d.targetHistory?.map((v) => v.until), ['2026-11-09', '2026-12-18']);
    assert.equal(dayCal(d, '2026-12-01'), 800);
  });

  it('is bounded', () => {
    let t = trainee(100);
    for (let i = 0; i < MAX_TARGET_VERSIONS + 10; i++) {
      const day = `2025-${String(1 + Math.floor(i / 28)).padStart(2, '0')}-${String(1 + (i % 28)).padStart(2, '0')}`;
      t = applyTargetHistory(t, withCal(t, 200 + i), day, '2025-06-01');
    }
    assert.equal(t.targetHistory?.length, MAX_TARGET_VERSIONS);
  });
});

describe('helpers', () => {
  it('normalizeTargetEffectiveFrom bounds the date', () => {
    assert.equal(normalizeTargetEffectiveFrom(undefined, TODAY), TODAY);
    assert.equal(normalizeTargetEffectiveFrom('bad', TODAY), TODAY);
    assert.equal(normalizeTargetEffectiveFrom('2026-02-30', TODAY), TODAY);
    assert.equal(normalizeTargetEffectiveFrom('2026-12-01', TODAY), '2026-12-01');
    assert.equal(normalizeTargetEffectiveFrom('2020-01-01', TODAY), TODAY);
    assert.equal(normalizeTargetEffectiveFrom('2027-06-01', TODAY), TODAY);
    assert.equal(normalizeTargetEffectiveFrom('all', TODAY), 'all');
  });

  it('sanitizeTargetHistory drops junk, sorts and dedups', () => {
    const h = sanitizeTargetHistory([
      { until: '2026-12-10', tol: 10, w: [['a', 'A', 100, 1, 2, 3]] },
      { until: 'nope', tol: 10, w: [] },
      { until: '2026-12-01', tol: 99, w: [['b', 'B', -5, 'x', 2, 3, '08:00'], [5]] },
      { until: '2026-12-10', tol: 10, w: [['c', 'C', 200, 1, 2, 3]] },
      'junk',
    ]);
    assert.deepEqual(h.map((v) => v.until), ['2026-12-01', '2026-12-10']);
    assert.deepEqual(h[0].w, [['b', 'B', 0, 0, 2, 3, '08:00']]);
    assert.equal(h[0].tol, 30);
    assert.equal(h[1].w[0][0], 'c');
  });

  it('trimTargetHistoryFrom keeps only entries that can cover the days sent', () => {
    const h: TargetVersion[] = [
      { until: '2026-11-01', tol: 10, w: [] },
      { until: '2026-12-08', tol: 10, w: [] },
      { until: '2026-12-15', tol: 10, w: [] },
    ];
    assert.deepEqual(trimTargetHistoryFrom(h, '2026-12-05')?.map((v) => v.until), ['2026-12-08', '2026-12-15']);
  });
});

describe('old days keep their own targets on a trimmed client copy', () => {
  const v = (until: string, kcal: number): TargetVersion => ({ until, tol: 10, w: [['m1', 'בוקר', kcal, 30, 40, 10]] });
  const full = [v('2026-11-10', 500), v('2026-11-30', 400)];

  it('the signature follows the stored history', () => {
    assert.equal(targetHistorySignature(undefined), '');
    assert.equal(targetHistorySignature(full), targetHistorySignature(JSON.parse(JSON.stringify(full))));
    assert.notEqual(targetHistorySignature(full), targetHistorySignature([full[0]]));
    assert.notEqual(targetHistorySignature(full), targetHistorySignature([full[0], v('2026-11-30', 401)]));
  });

  it('a trimmed copy plus the version sent with an old day resolves that day right, and a later trimmed copy keeps it', () => {
    const trimmed = trimTargetHistoryFrom(full, '2026-11-25'); // what the 14-day sync sends
    assert.deepEqual(trimmed?.map((x) => x.until), ['2026-11-30']);
    // before the fix: 2026-11-05 resolved to the 400 version (the oldest one the client had)
    assert.equal(targetVersionForDate({ targetHistory: trimmed }, '2026-11-05')?.w[0][2], 400);
    const dayVersion = targetVersionForDate({ targetHistory: full }, '2026-11-05');
    const held = mergeKnownTargetVersions([dayVersion!], trimmed, true);
    assert.equal(targetVersionForDate({ targetHistory: held }, '2026-11-05')?.w[0][2], 500);
    assert.equal(targetVersionForDate({ targetHistory: held }, '2026-11-20')?.w[0][2], 400);
    // the next poll (same stored history) keeps the old version
    const afterPoll = mergeKnownTargetVersions(trimmed, held, true);
    assert.equal(targetVersionForDate({ targetHistory: afterPoll }, '2026-11-05')?.w[0][2], 500);
    // a changed stored history: the server copy alone (the client then fetches the whole history)
    assert.deepEqual(mergeKnownTargetVersions(trimmed, held, false), trimmed);
  });
});
