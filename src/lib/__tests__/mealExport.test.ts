import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  EXPORT_MAX_DAYS_PER_REQUEST,
  addDaysIso,
  buildMealExportChunk,
  computeMealSuspicionFlags,
  exceedsResponseCap,
  firstHistoryTimestamp,
  inclusiveDayCount,
  isIsoDate,
  makePseudonym,
  mergeExportChunks,
  splitRangeIntoChunks,
  validateExportRange,
  type ExportMeal,
} from '../mealExport';
import { buildReportHtml, escapeHtml } from '../mealExportHtml';
import { buildPrompt, PROMPT_TEMPLATES, templatesFor, toCompactText } from '../exportPrompts';
import type { LoggedFoodItem, TraineeProfile } from '../../types/nutrition';

const item = (over: Partial<LoggedFoodItem> = {}): LoggedFoodItem => ({
  id: 'i1', name: 'אורז', unitLabel: 'כוס', quantity: 1, grams: 150,
  macros: { calories: 195, protein: 4, carbs: 42, fat: 0.5 }, source: 'ai-photo', ...over,
});

function trainee(): TraineeProfile {
  const tpl = (id: string) => ({ id, name: id, description: '', dayType: 'workout' as const, tolerancePercent: 10,
    meals: [{ id: 'lunch', name: 'צהריים', targets: { calories: 700, protein: 40, carbs: 80, fat: 20 } }] });
  return {
    id: 'tr-1', email: 'a@b.c', status: 'active', name: 'דנה כהן', avatar: 'ד', phone: '0501234567', goal: 'חיטוב',
    currentWeight: 70, targetWeight: 65, tolerancePercent: 10, primaryCoachId: 'c1', sharedCoachIds: [],
    workoutTemplate: tpl('w'), restTemplate: { ...tpl('r'), dayType: 'rest' }, favoriteFoodIds: [],
    weightHistory: [{ date: '2026-11-02', weight: 70.2 }, { date: '2026-12-30', weight: 69 }],
    coachAiNotes: 'secret-note',
    logs: {
      '2026-11-02': { date: '2026-11-02', dayType: 'workout', waterCups: 3, waterGoal: 8, meals: {
        lunch: { mealSlotId: 'lunch', mealTime: '13:00', updatedAt: '2026-11-03T09:00:00Z', coachFeedback: 'יפה', photoDataUrl: 'data:image/png;base64,AAAA',
          items: [item(), item({ id: 'i2', name: 'עוף', grams: 120, macros: { calories: 200, protein: 35, carbs: 0, fat: 5 } })],
          history: [
            { id: 'h2', timestamp: '2026-11-03T09:00:00Z', timeLabel: '', kind: 'manual_edit', actorId: 'x', actorName: 'x', actorRole: 'trainee', summary: '' },
            { id: 'h1', timestamp: '2026-11-02T20:30:00Z', timeLabel: '', kind: 'ai_analyze', actorId: 'x', actorName: 'x', actorRole: 'trainee', summary: '',
              itemsSnapshot: [item({ grams: 100, macros: { calories: 130, protein: 3, carbs: 28, fat: 0.3 } })], aiDetail: { mode: 'text', prompt: 'אורז ועוף', engine: 'gemini' } },
          ] } } },
      '2026-11-10': { date: '2026-11-10', dayType: 'rest', waterCups: 0, waterGoal: 8, meals: {} },
    },
  } as unknown as TraineeProfile;
}

describe('date range logic', () => {
  it('validates ISO dates strictly', () => {
    assert.equal(isIsoDate('2026-02-29'), false);
    assert.equal(isIsoDate('2026-02-28'), true);
    assert.equal(isIsoDate('26-1-1'), false);
  });
  it('rejects reversed, invalid and too-long ranges', () => {
    assert.equal(validateExportRange('2026-11-05', '2026-11-01', 31).ok, false);
    assert.equal(validateExportRange('nope', '2026-11-01', 31).ok, false);
    const long = validateExportRange('2026-01-01', '2026-12-31', 31);
    assert.equal(long.ok, false);
    assert.equal(validateExportRange('2026-11-01', '2026-11-30', 31).ok, true);
  });
  it('counts inclusive days and crosses DST/month boundaries', () => {
    assert.equal(inclusiveDayCount('2026-03-26', '2026-03-28'), 3);
    assert.equal(addDaysIso('2026-12-31', 1), '2027-01-01');
  });
  it('splits ranges into contiguous chunks of at most N days', () => {
    const ch = splitRangeIntoChunks('2026-01-01', '2026-03-10', EXPORT_MAX_DAYS_PER_REQUEST);
    assert.equal(ch[0].from, '2026-01-01');
    assert.equal(ch[ch.length - 1].to, '2026-03-10');
    let covered = 0;
    ch.forEach((c, i) => {
      const n = inclusiveDayCount(c.from, c.to);
      assert.ok(n <= EXPORT_MAX_DAYS_PER_REQUEST);
      covered += n;
      if (i > 0) assert.equal(c.from, addDaysIso(ch[i - 1].to, 1));
    });
    assert.equal(covered, inclusiveDayCount('2026-01-01', '2026-03-10'));
    assert.deepEqual(splitRangeIntoChunks('2026-05-05', '2026-05-05'), [{ from: '2026-05-05', to: '2026-05-05' }]);
  });
});

describe('buildMealExportChunk', () => {
  it('exports items, totals, targets, honest timestamps and no images', () => {
    const c = buildMealExportChunk(trainee(), '2026-11-01', '2026-11-30', { mode: 'coach', anonymize: false, includeAi: false });
    assert.equal(c.days.length, 1); // the empty rest day has no meals/metrics
    const m = c.days[0].meals[0];
    assert.equal(m.userTime, '13:00');
    assert.equal(m.firstEventAt, '2026-11-02T20:30:00Z'); // oldest history event, not the newest
    assert.equal(m.lastUpdatedAt, '2026-11-03T09:00:00Z');
    assert.equal(m.totals.kcal, 395);
    assert.equal(c.days[0].targets?.kcal, 700);
    assert.equal(m.photoCount, 1);
    assert.ok(!JSON.stringify(c).includes('base64'));
    assert.match(c.timeDisclaimer, /לא מדויקות/);
    assert.equal(c.weighIns?.length, 1); // 12-30 is outside the range
    assert.equal(c.trainee.name, 'דנה כהן');
    assert.equal(m.coachFeedback, 'יפה');
  });
  it('anonymizes: no name/email/phone/notes/feedback, stable pseudonym', () => {
    const opts = { mode: 'admin' as const, anonymize: true, includeAi: true, pseudonym: () => makePseudonym('abcdef0123456789') };
    const c = buildMealExportChunk(trainee(), '2026-11-01', '2026-11-30', opts);
    const s = JSON.stringify(c);
    for (const leak of ['דנה', 'a@b.c', '0501234567', 'secret-note', 'tr-1', 'יפה']) assert.ok(!s.includes(leak), `leaked ${leak}`);
    assert.equal(c.trainee.ref, 'T-abcdef01');
    assert.equal(c.trainee.anonymized, true);
  });
  it('compares the AI-saved snapshot with the final items', () => {
    const c = buildMealExportChunk(trainee(), '2026-11-01', '2026-11-30', { mode: 'admin', anonymize: true, includeAi: true });
    const ai = c.days[0].meals[0].ai!;
    assert.equal(ai.savedByAi?.length, 1);
    assert.equal(ai.editedAfterAi, true);
    assert.equal(ai.engine, 'gemini');
    assert.ok(c.days[0].meals[0].flags?.some((f) => f.code === 'AI_ITEMS_EDITED'));
  });
  it('merges chunks without duplicating days', () => {
    const a = buildMealExportChunk(trainee(), '2026-11-01', '2026-11-05', { mode: 'coach', anonymize: false, includeAi: false });
    const b = buildMealExportChunk(trainee(), '2026-11-06', '2026-11-30', { mode: 'coach', anonymize: false, includeAi: false }, false);
    const m = mergeExportChunks([b, a, a]);
    assert.equal(m.days.length, 1);
    assert.equal(m.range.from, '2026-11-01');
    assert.equal(m.range.to, '2026-11-30');
  });
  it('firstHistoryTimestamp does not depend on array order', () => {
    assert.equal(firstHistoryTimestamp([{ timestamp: 'b' }, { timestamp: 'a' }, { timestamp: 'c' }] as never), 'a');
    assert.equal(firstHistoryTimestamp(undefined), undefined);
  });
});

describe('suspicion flags', () => {
  const meal = (items: ExportMeal['items']): ExportMeal => ({
    slotId: 's', slotName: 'x', items,
    totals: items.reduce((a, i) => ({ kcal: a.kcal + i.kcal, protein: a.protein + i.protein, carbs: a.carbs + i.carbs, fat: a.fat + i.fat }), { kcal: 0, protein: 0, carbs: 0, fat: 0 }),
  });
  const it1 = (o: Partial<ExportMeal['items'][0]>): ExportMeal['items'][0] => ({ name: 'x', unit: '', qty: 1, grams: 100, kcal: 200, protein: 10, carbs: 20, fat: 9.5, source: 'manual', ...o });
  const codes = (m: ExportMeal) => computeMealSuspicionFlags(m).map((f) => f.code);

  it('passes a consistent meal', () => {
    assert.deepEqual(codes(meal([it1({ kcal: 205, protein: 10, carbs: 20, fat: 9.4 })])), []);
  });
  it('flags kcal/macro mismatch beyond tolerance only', () => {
    assert.ok(codes(meal([it1({ kcal: 600 })])).includes('ITEM_KCAL_MACRO_MISMATCH'));
    assert.ok(!codes(meal([it1({ kcal: 215 })])).includes('ITEM_KCAL_MACRO_MISMATCH')); // within 60 kcal
  });
  it('flags zero kcal, no items, absurd values', () => {
    assert.ok(codes(meal([it1({ kcal: 0, protein: 0, carbs: 0, fat: 0 })])).includes('ZERO_KCAL'));
    assert.deepEqual(codes(meal([])), ['NO_ITEMS']);
    assert.ok(codes(meal([it1({ grams: 5000 })])).includes('ABSURD_GRAMS'));
    assert.ok(codes(meal([it1({ kcal: 3000, protein: 100, carbs: 300, fat: 130 })])).includes('ABSURD_KCAL_MEAL'));
    assert.ok(codes(meal([it1({ grams: 10, kcal: 500 })])).includes('KCAL_DENSITY_HIGH'));
    assert.ok(codes(meal([it1({ grams: 0 })])).includes('ZERO_GRAMS'));
    assert.ok(codes(meal([it1({ kcal: -5 })])).includes('NEGATIVE_VALUE'));
  });
  it('does not double count components', () => {
    const parent = it1({ kcal: 300, protein: 20, carbs: 30, fat: 11, components: [it1({ kcal: 300, protein: 20, carbs: 30, fat: 11 })] });
    assert.deepEqual(codes(meal([parent])), []);
  });
});

describe('size cap', () => {
  it('detects oversize payloads by UTF-8 bytes', () => {
    assert.equal(exceedsResponseCap('a'.repeat(100), 100), false);
    assert.equal(exceedsResponseCap('א'.repeat(60), 100), true); // 2 bytes each
  });
});

describe('HTML report', () => {
  it('is self-contained RTL Hebrew with the disclaimer and escaped content', () => {
    const t = trainee();
    t.name = '<script>x</script>';
    const c = buildMealExportChunk(t, '2026-11-01', '2026-11-30', { mode: 'coach', anonymize: false, includeAi: false });
    const html = buildReportHtml(c);
    assert.match(html, /<html lang="he" dir="rtl">/);
    assert.ok(html.includes('לא מדויקות'));
    assert.ok(!html.includes('<script>'));
    assert.ok(!/(src|href)=["']https?:/i.test(html));
    assert.ok(!/<img|url\(|@import|base64/i.test(html));
    assert.ok(html.includes('@media print'));
    assert.equal(escapeHtml(`<a href="x">&'`), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;');
  });
});

describe('prompts', () => {
  it('every template carries the time caveat and an output format', () => {
    assert.ok(templatesFor('coach').length >= 3);
    assert.ok(templatesFor('admin').length >= 2);
    for (const t of PROMPT_TEMPLATES) {
      assert.ok(t.body.includes('אזהרת דיוק זמנים') || t.id === 'coach-trainee-summary' && t.body.includes('לא מהימנות'), t.id);
      assert.ok(/פורמט|דרישות/.test(t.body), t.id);
    }
  });
  it('embeds compact data and never raw ids when anonymized', () => {
    const c = buildMealExportChunk(trainee(), '2026-11-01', '2026-11-30', { mode: 'admin', anonymize: true, includeAi: true, pseudonym: () => 'T-1234abcd' });
    const text = toCompactText([c]);
    assert.ok(text.includes('T-1234abcd'));
    assert.ok(!text.includes('tr-1'));
    assert.ok(text.length < JSON.stringify(c).length / 2);
    const p = buildPrompt({ template: PROMPT_TEMPLATES[0], from: '2026-11-01', to: '2026-11-30', anonymized: true, embeddedData: text });
    assert.ok(p.includes('תחילת הנתונים') && p.includes('אנונימיים'));
  });
});

describe('unified meal chat export', () => {
  it('exports active chat messages without image URLs or deleted messages and renders escaped HTML', () => {
    const t = trainee();
    t.logs['2026-11-02'].meals.lunch.chat = [
      {
        id: 'm1',
        senderId: 'tr-1',
        senderName: 'דנה כהן',
        senderRole: 'trainee',
        text: 'אפשר להחליף את האורז בפסטה? <img src="https://evil.test/x">',
        photoUrls: ['https://cdn.example.com/chat-secret.jpg'],
        createdAt: '2026-11-02T14:00:00.000Z',
      },
      {
        id: 'm2',
        senderId: 'c1',
        senderName: 'אביב המאמן',
        senderRole: 'coach',
        text: 'נמחקה',
        createdAt: '2026-11-02T14:05:00.000Z',
        deleted: true,
      },
      {
        id: 'm3',
        senderId: 'c1',
        senderName: 'אביב המאמן',
        senderRole: 'coach',
        text: 'כן, 150 גרם פסטה מבושלת מצוין!',
        createdAt: '2026-11-02T14:10:00.000Z',
      },
    ];
    delete t.logs['2026-11-02'].meals.lunch.coachFeedback;

    const c = buildMealExportChunk(t, '2026-11-01', '2026-11-30', { mode: 'coach', anonymize: false, includeAi: false });
    const exportedMeal = c.days[0].meals[0];
    assert.equal(exportedMeal.chatMessages?.length, 2);
    assert.equal(exportedMeal.chatMessages?.[0].role, 'trainee');
    assert.equal(exportedMeal.chatMessages?.[1].text, 'כן, 150 גרם פסטה מבושלת מצוין!');
    assert.equal(exportedMeal.coachFeedback, 'כן, 150 גרם פסטה מבושלת מצוין!');
    assert.ok(!JSON.stringify(c).includes('chat-secret.jpg'));

    const html = buildReportHtml(c);
    assert.ok(html.includes('שיחה בארוחה:'));
    assert.ok(html.includes('כן, 150 גרם פסטה מבושלת מצוין!'));
    assert.ok(!/<img|url\(|@import|base64/i.test(html));
    assert.ok(!/(src|href)=["']https?:/i.test(html));
  });

  it('drops chatMessages and chat PII completely when anonymize is true', () => {
    const t = trainee();
    t.logs['2026-11-02'].meals.lunch.chat = [
      {
        id: 'm1',
        senderId: 'tr-1',
        senderName: 'דנה כהן',
        senderRole: 'trainee',
        text: 'הודעה פרטית של דנה עם מאמן סודי',
        createdAt: '2026-11-02T14:00:00.000Z',
      },
    ];
    const c = buildMealExportChunk(t, '2026-11-01', '2026-11-30', {
      mode: 'admin',
      anonymize: true,
      includeAi: false,
      pseudonym: () => 'T-anon1234',
    });
    assert.equal(c.days[0].meals[0].chatMessages, undefined);
    assert.equal(c.days[0].meals[0].coachFeedback, undefined);
    const json = JSON.stringify(c);
    assert.ok(!json.includes('הודעה פרטית'));
    assert.ok(!json.includes('דנה'));
  });

  it('Round 3 Gap 7: omits dormant restTemplate metadata and dormant rest slot names when enableWorkoutRestSplit is false', () => {
    const base = trainee();
    const withDormantRest: TraineeProfile = {
      ...base,
      enableWorkoutRestSplit: false,
      workoutTemplate: {
        id: 'w-active',
        name: 'Active Workout',
        description: '',
        dayType: 'workout',
        tolerancePercent: 10,
        meals: [
          {
            id: 'lunch',
            name: 'צהריים אחיד',
            targets: { calories: 700, protein: 40, carbs: 80, fat: 20 },
          },
        ],
      },
      restTemplate: {
        id: 'r-dormant',
        name: 'Secret Dormant Rest',
        description: '',
        dayType: 'rest',
        tolerancePercent: 10,
        meals: [
          {
            id: 'lunch',
            name: 'צהריים סודי למנוחה',
            targets: { calories: 400, protein: 30, carbs: 35, fat: 12 },
          },
          {
            id: 'rest-only',
            name: 'ארוחת לילה מנוחה סודית',
            targets: { calories: 250, protein: 20, carbs: 10, fat: 8 },
          },
        ],
      },
      logs: {
        '2026-11-02': {
          date: '2026-11-02',
          dayType: 'rest',
          waterCups: 3,
          waterGoal: 8,
          meals: {
            lunch: {
              mealSlotId: 'lunch',
              mealTime: '13:00',
              updatedAt: '2026-11-02T13:00:00Z',
              items: [item()],
            },
            'rest-only': {
              mealSlotId: 'rest-only',
              mealTime: '21:00',
              updatedAt: '2026-11-02T21:00:00Z',
              items: [item({ id: 'i-night', name: 'קוטג׳', grams: 100 })],
            },
          },
        },
      },
    };

    const chunkNoSplit = buildMealExportChunk(withDormantRest, '2026-11-01', '2026-11-30', {
      mode: 'coach',
      anonymize: false,
      includeAi: false,
    });
    assert.equal(chunkNoSplit.trainee?.templates?.rest, undefined);
    const serializedNoSplit = JSON.stringify(chunkNoSplit);
    assert.ok(!serializedNoSplit.includes('Secret Dormant Rest'));
    assert.ok(!serializedNoSplit.includes('צהריים סודי למנוחה'));
    assert.ok(!serializedNoSplit.includes('ארוחת לילה מנוחה סודית'));
    const noSplitLunch = chunkNoSplit.days[0].meals.find((m) => m.slotId === 'lunch');
    assert.equal(noSplitLunch?.slotName, 'צהריים אחיד');

    const chunkWithSplit = buildMealExportChunk(
      { ...withDormantRest, enableWorkoutRestSplit: true },
      '2026-11-01',
      '2026-11-30',
      { mode: 'coach', anonymize: false, includeAi: false }
    );
    assert.ok(chunkWithSplit.trainee?.templates?.rest);
    const splitLunch = chunkWithSplit.days[0].meals.find((m) => m.slotId === 'lunch');
    const splitRestOnly = chunkWithSplit.days[0].meals.find((m) => m.slotId === 'rest-only');
    assert.equal(splitLunch?.slotName, 'צהריים סודי למנוחה');
    assert.equal(splitRestOnly?.slotName, 'ארוחת לילה מנוחה סודית');
  });
});


describe('export shows the current name of a renamed workout type', () => {
  it('uses the catalog label for logs with an id and the stored label otherwise', () => {
    const t = trainee() as any;
    t.activityTargets = { workoutTypes: ['Hot Yoga'], workoutTypeCatalog: [{ id: 'wt_aaaaaaaa', label: 'Hot Yoga' }] };
    t.logs['2026-11-02'].workoutLog = { completed: true, workoutType: 'Yoga', workoutTypeId: 'wt_aaaaaaaa', durationMinutes: 40 };
    t.logs['2026-11-10'].workoutLog = { completed: true, workoutType: 'Old free text', durationMinutes: 30 };
    const c = buildMealExportChunk(t, '2026-11-01', '2026-11-30', { mode: 'coach', anonymize: false, includeAi: false }) as any;
    const byDate = Object.fromEntries(c.days.map((d: any) => [d.date, d.workout?.type]));
    assert.equal(byDate['2026-11-02'], 'Hot Yoga');
    assert.equal(byDate['2026-11-10'], 'Old free text');
  });
});
