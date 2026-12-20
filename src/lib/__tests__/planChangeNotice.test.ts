import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildPlanChangeNotice,
  planNoticePushItem,
  prependTraineePushHistory,
  TRAINEE_PUSH_HISTORY_MAX,
} from '@/lib/traineeMealPushNotifier';
import type { NutritionTemplate, TraineePushHistoryEntry, TraineeProfile } from '@/types/nutrition';

const tpl = (dayType: 'workout' | 'rest', meals: Array<[string, string, number, number, number, number]>): NutritionTemplate =>
  ({
    id: `t-${dayType}`,
    name: 'plan',
    dayType,
    meals: meals.map(([id, name, calories, protein, carbs, fat]) => ({ id, name, targets: { calories, protein, carbs, fat } })),
  }) as NutritionTemplate;

const W = tpl('workout', [['m1', 'בוקר', 600, 40, 60, 20], ['m2', 'צהריים', 1250, 100, 120, 40]]);
const R = tpl('rest', [['m1', 'בוקר', 500, 40, 40, 20], ['m2', 'צהריים', 1100, 90, 100, 40]]);
const today = '2026-12-20';

describe('buildPlanChangeNotice', () => {
  it('shows the new daily totals against the old ones, from today', () => {
    const next = { workoutTemplate: tpl('workout', [['m1', 'בוקר', 900, 60, 60, 20], ['m2', 'צהריים', 1250, 100, 120, 40]]) };
    const n = buildPlanChangeNotice({ workoutTemplate: W }, next, { coachName: 'דנה', today, nowIso: 'x', pushId: 'p1' })!;
    assert.equal(n.title, 'המאמן דנה עדכן את התפריט שלך ✨');
    assert.equal(n.body, 'יעד יומי: 2,150 קק״ל (היה 1,850), חלבון 160 ג׳ (היה 140). החל מהיום.');
    assert.equal(n.targetDate, today);
    assert.deepEqual(n.historyEntry, {
      id: 'p1', title: n.title, body: n.body, sentAt: 'x', sentByCoachName: 'דנה', targetScreen: 'journal', targetDate: today,
    });
  });

  it('names the changed meals when the totals stay the same', () => {
    const moved = tpl('workout', [['m1', 'בוקר', 700, 50, 70, 25], ['m2', 'צהריים', 1150, 90, 110, 35]]);
    const n = buildPlanChangeNotice({ workoutTemplate: W }, { workoutTemplate: moved }, { coachName: 'A', today })!;
    assert.equal(n.body, 'יעד יומי: עודכנו בוקר, צהריים. החל מהיום.');
  });

  it('reports each day type when split, and a future start opens on that day', () => {
    const prev = { workoutTemplate: W, restTemplate: R, enableWorkoutRestSplit: true };
    const next = { ...prev, restTemplate: tpl('rest', [['m1', 'בוקר', 400, 40, 30, 20], ['m2', 'צהריים', 1100, 90, 100, 40]]) };
    const n = buildPlanChangeNotice(prev, next, { coachName: 'A', today, effectiveFrom: '2026-12-25' })!;
    assert.equal(n.body, 'יום מנוחה: 1,500 קק״ל (היה 1,600), פחמימות 130 ג׳ (היה 140). החל מ־25/12.');
    assert.equal(n.targetDate, '2026-12-25');
  });

  it('a past start or all days still opens today', () => {
    const next = { workoutTemplate: tpl('workout', [['m1', 'בוקר', 500, 40, 60, 20], ['m2', 'צהריים', 1250, 100, 120, 40]]) };
    const past = buildPlanChangeNotice({ workoutTemplate: W }, next, { coachName: 'A', today, effectiveFrom: '2026-12-10' })!;
    assert.ok(past.body.endsWith('החל מ־10/12.'));
    assert.equal(past.targetDate, today);
    const all = buildPlanChangeNotice({ workoutTemplate: W }, next, { coachName: 'A', today, effectiveFrom: 'all' })!;
    assert.ok(all.body.endsWith('השינוי חל גם על הימים הקודמים.'));
    assert.equal(all.targetDate, today);
  });

  it('splitting and merging are reported with the rest-day targets', () => {
    const split = buildPlanChangeNotice(
      { workoutTemplate: W, restTemplate: R, enableWorkoutRestSplit: false },
      { workoutTemplate: W, restTemplate: R, enableWorkoutRestSplit: true },
      { coachName: 'A', today }
    )!;
    assert.equal(
      split.body,
      'התפריט הופרד: יעדים נפרדים ליום אימון וליום מנוחה. יום מנוחה: 1,600 קק״ל (היה 1,850), חלבון 130 ג׳ (היה 140), פחמימות 140 ג׳ (היה 180). החל מהיום.'
    );
    const merged = buildPlanChangeNotice(
      { workoutTemplate: W, restTemplate: R, enableWorkoutRestSplit: true },
      { workoutTemplate: W, restTemplate: R, enableWorkoutRestSplit: false },
      { coachName: 'A', today }
    )!;
    assert.equal(merged.body, 'התפריט אוחד: אותם יעדים ביום אימון וביום מנוחה. החל מהיום.');
  });

  it('no notice when nothing the trainee plans by changed', () => {
    assert.equal(buildPlanChangeNotice({ workoutTemplate: W }, { workoutTemplate: { ...W, tolerancePercent: 20 } as NutritionTemplate }, { coachName: 'A', today }), null);
    // the rest template is not used while the plan is unified
    assert.equal(
      buildPlanChangeNotice({ workoutTemplate: W, restTemplate: R }, { workoutTemplate: W, restTemplate: W }, { coachName: 'A', today }),
      null
    );
  });

  it('marks inbox-only entries and names an assigned template', () => {
    const next = { workoutTemplate: tpl('workout', [['m1', 'בוקר', 600, 40, 60, 20]]) };
    const n = buildPlanChangeNotice({ workoutTemplate: W }, next, { coachName: 'A', today, templateName: 'חיטוב', inboxOnly: true })!;
    assert.equal(n.historyEntry.inboxOnly, true);
    assert.ok(n.body.startsWith('הוקצה התפריט "חיטוב". יעד יומי: 600 קק״ל (היה 1,850)'), n.body);
  });

  it('the push opens today, reuses the inbox id and does not write a second entry', () => {
    const next = { workoutTemplate: tpl('workout', [['m1', 'בוקר', 600, 40, 60, 20]]) };
    const n = buildPlanChangeNotice({ workoutTemplate: W }, next, { coachName: 'A', today, effectiveFrom: '2026-12-25' })!;
    const item = planNoticePushItem(n, { id: 'tr' } as TraineeProfile, 'A', today, 'https://x');
    assert.equal(item.date, today);
    assert.equal(item.pushId, n.pushId);
    assert.equal(item.historyRecorded, true);
    assert.equal(item.screen, 'journal');
  });
});

describe('prependTraineePushHistory', () => {
  it('puts the entry first, drops a same-id copy and keeps the shared cap', () => {
    const old = Array.from({ length: 70 }, (_, i) => ({ id: `e${i}`, title: '', body: '', sentAt: '' })) as TraineePushHistoryEntry[];
    const out = prependTraineePushHistory([{ id: 'n', title: 'old', body: '', sentAt: '' }, ...old], { id: 'n', title: 'new', body: '', sentAt: '' });
    assert.equal(out.length, TRAINEE_PUSH_HISTORY_MAX);
    assert.equal(out[0].title, 'new');
    assert.equal(out.filter((e) => e.id === 'n').length, 1);
  });
});
