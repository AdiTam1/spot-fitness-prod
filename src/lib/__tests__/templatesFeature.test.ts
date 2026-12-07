import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-tpl-test-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of [
  'SUPABASE_URL',
  'SUPABASE_SERVICE_ROLE_KEY',
  'SUPABASE_ANON_KEY',
  'NEXT_PUBLIC_SUPABASE_URL',
  'NEXT_PUBLIC_SUPABASE_ANON_KEY',
  'CRON_SECRET',
]) {
  delete env[k];
}
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'tpl-test-secret';
env.COACH_EMAIL = 'admin@tpl.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'tpl-invite';

type Handler = (req: NextRequest) => Promise<Response> | Response;

let ipCounter = 1;
function mkReq(
  url: string,
  method: string,
  cookie?: string,
  body?: unknown
): NextRequest {
  const headers: Record<string, string> = {
    'x-real-ip': `10.10.0.${(ipCounter++ % 240) + 1}`,
    origin: 'http://localhost',
  };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
}

function cookieOf(res: Response): string {
  const raw = res.headers
    .getSetCookie()
    .find((c) => c.startsWith('spot_session_token='));
  assert.ok(raw, 'Expected spot_session_token cookie');
  return raw.split(';')[0];
}

let adminCookie = '';
let coachBCookie = '';
let coachBId = '';

before(async () => {
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<
    string,
    Handler
  >;
  const dataRoute = (await import('../../app/api/data/route')) as unknown as Record<
    string,
    Handler
  >;

  const admRes = await sess.POST(
    mkReq('/api/auth/session', 'POST', undefined, {
      action: 'login',
      email: 'admin@tpl.test',
      password: 'Admin-Pass-1',
    })
  );
  assert.equal(admRes.status, 200);
  adminCookie = cookieOf(admRes);

  const createCoachRes = await dataRoute.POST(
    mkReq('/api/data', 'POST', adminCookie, {
      action: 'admin-create-coach',
      name: 'Coach Bravo',
      email: 'bravo@tpl.test',
      password: 'Bravo-Pass-1',
      phone: '0501234567',
      inviteCode: 'bravo-code',
    })
  );
  assert.equal(createCoachRes.status, 200);
  const coachJson = await createCoachRes.json();
  coachBId = coachJson.coach.id;

  const bravoLoginRes = await sess.POST(
    mkReq('/api/auth/session', 'POST', undefined, {
      action: 'login',
      email: 'bravo@tpl.test',
      password: 'Bravo-Pass-1',
    })
  );
  assert.equal(bravoLoginRes.status, 200);
  coachBCookie = cookieOf(bravoLoginRes);
});

after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('Nutrition Templates Feature — Security, Sanitization, Helpers & Routes', () => {
  it('blocks reserved __spot_system_* IDs and invalid template payloads on save-template and delete-template', async () => {
    const dataRoute = (await import('../../app/api/data/route')) as unknown as Record<
      string,
      Handler
    >;

    const badSystemIdRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', adminCookie, {
        action: 'save-template',
        template: {
          id: '__spot_system_coaches_and_groups__',
          name: 'Hacked',
          description: '',
          dayType: 'workout',
          tolerancePercent: 10,
          meals: [{ id: 'm1', name: 'Breakfast', targets: { calories: 400, protein: 30, carbs: 40, fat: 10 } }],
        },
      })
    );
    assert.equal(badSystemIdRes.status, 400);

    const badDeleteSystemIdRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', adminCookie, {
        action: 'delete-template',
        templateId: '__spot_system_coaches_and_groups__',
      })
    );
    assert.equal(badDeleteSystemIdRes.status, 400);

    const invalidIdRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', adminCookie, {
        action: 'save-template',
        template: {
          id: '../escape',
          name: 'Bad ID',
          description: '',
          dayType: 'workout',
          tolerancePercent: 10,
          meals: [{ id: 'm1', name: 'Breakfast', targets: { calories: 400, protein: 30, carbs: 40, fat: 10 } }],
        },
      })
    );
    assert.equal(invalidIdRes.status, 400);

    const sanitizedSaveRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', coachBCookie, {
        action: 'save-template',
        template: {
          id: 'tpl-bravo-clean-1',
          name: '<b>My Cut</b>',
          description: 'Desc',
          dayType: 'rest',
          tolerancePercent: 99,
          ownerCoachId: 'coach-admin', // must be ignored/overridden to Coach B
          meals: [
            {
              id: 'meal-1',
              name: 'בוקר',
              timeHint: '8:05',
              targets: { calories: 999999, protein: -5, carbs: 40, fat: 10 },
              recommendedOptions: ['  חביתה  ', 'חביתה', '<script>alert(1)</script>טונה'],
            },
          ],
        },
      })
    );
    assert.equal(sanitizedSaveRes.status, 200);
    const saved = (await sanitizedSaveRes.json()).template;
    assert.equal(saved.ownerCoachId, coachBId);
    assert.equal(saved.tolerancePercent, 30);
    assert.equal(saved.meals[0].timeHint, '08:05');
    assert.equal(saved.meals[0].targets.calories, 10000);
    assert.equal(saved.meals[0].targets.protein, 0);
    assert.equal(saved.meals[0].recommendedOptions.length, 2);
  });

  it('prevents coaches from overwriting/deleting system templates and prevents admin from deleting last system template', async () => {
    const dataRoute = (await import('../../app/api/data/route')) as unknown as Record<
      string,
      Handler
    >;

    const coachEditSystemRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', coachBCookie, {
        action: 'save-template',
        template: {
          id: 'tpl-cut-1850',
          name: 'Hijack',
          description: '',
          dayType: 'workout',
          tolerancePercent: 10,
          meals: [{ id: 'm1', name: 'בוקר', targets: { calories: 300, protein: 25, carbs: 30, fat: 8 } }],
        },
      })
    );
    assert.equal(coachEditSystemRes.status, 403);

    // Delete all but one system template, verify final one is blocked
    const { getServerDbState } = await import('../../lib/serverStore');
    const state = await getServerDbState();
    const systemIds = state.templates
      .filter((t) => !t.ownerCoachId || t.ownerCoachId === 'coach-admin')
      .map((t) => t.id);

    for (let i = 0; i < systemIds.length - 1; i++) {
      const delRes = await dataRoute.POST(
        mkReq('/api/data', 'POST', adminCookie, {
          action: 'delete-template',
          templateId: systemIds[i],
        })
      );
      assert.equal(delRes.status, 200);
    }

    const lastSystemId = systemIds[systemIds.length - 1];
    const delLastRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', adminCookie, {
        action: 'delete-template',
        templateId: lastSystemId,
      })
    );
    assert.equal(delLastRes.status, 400);
  });

  it('deduplicates coach onboarding starter templates and keeps self-registration deterministic', async () => {
    const dataRoute = (await import('../../app/api/data/route')) as unknown as Record<
      string,
      Handler
    >;
    const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<
      string,
      Handler
    >;
    const { updateServerMetaState, getServerDbState } = await import('../../lib/serverStore');

    const starter = {
      id: 'preset-starter',
      name: 'תפריט פתיחה ייחודי',
      description: 'desc',
      dayType: 'workout',
      tolerancePercent: 12,
      meals: [{ id: 'meal-1', name: 'בוקר', targets: { calories: 400, protein: 30, carbs: 40, fat: 10 } }],
    };

    const ob1 = await dataRoute.POST(
      mkReq('/api/data', 'POST', coachBCookie, {
        action: 'coach-complete-onboarding',
        starterTemplates: [starter, starter],
        onboarding: { specialty: 'cut' },
      })
    );
    assert.equal(ob1.status, 200);

    const ob2 = await dataRoute.POST(
      mkReq('/api/data', 'POST', coachBCookie, {
        action: 'coach-complete-onboarding',
        starterTemplates: [starter],
        onboarding: { specialty: 'cut' },
      })
    );
    assert.equal(ob2.status, 200);

    let st = await getServerDbState();
    const bravoStarterMatches = st.templates.filter(
      (t) => t.ownerCoachId === coachBId && t.name === 'תפריט פתיחה ייחודי'
    );
    assert.equal(bravoStarterMatches.length, 1);

    // Put Coach B's template first in state.templates and ensure self-registration still chooses system template
    await updateServerMetaState((prev) => ({
      ...prev,
      templates: [bravoStarterMatches[0], ...prev.templates.filter((t) => t.id !== bravoStarterMatches[0].id)],
    }));

    const regRes = await sess.POST(
      mkReq('/api/auth/session', 'POST', undefined, {
        action: 'register',
        name: 'Self Trainee',
        email: 'self@tpl.test',
        password: 'Self-Pass-1',
        inviteCode: 'tpl-invite',
      })
    );
    assert.equal(regRes.status, 200);
    st = await getServerDbState();
    const selfTrainee = st.trainees.find((t) => t.email === 'self@tpl.test');
    assert.ok(selfTrainee);
    assert.notEqual(selfTrainee.workoutTemplate.ownerCoachId, coachBId);
  });

  it('transfers coach-owned templates to coach-admin on deleteCoachWithOrphanProtection', async () => {
    const { deleteCoachWithOrphanProtection, getServerDbState, updateServerMetaState } =
      await import('../../lib/serverStore');

    await updateServerMetaState((prev) => ({
      ...prev,
      coaches: [
        ...prev.coaches,
        {
          id: 'coach-temp-del',
          email: 'temp@tpl.test',
          name: 'Temp Coach',
          avatar: 'T',
          password: 'hash',
          status: 'active',
          phone: '',
          inviteCode: 'temp-code',
          createdAt: new Date().toISOString(),
        },
      ],
      templates: [
        ...prev.templates,
        {
          id: 'tpl-owned-by-temp',
          name: 'Temp Owner Template',
          description: '',
          dayType: 'workout',
          tolerancePercent: 10,
          ownerCoachId: 'coach-temp-del',
          meals: [{ id: 'meal-1', name: 'בוקר', targets: { calories: 300, protein: 20, carbs: 30, fat: 10 } }],
        },
      ],
    }));

    await deleteCoachWithOrphanProtection('coach-temp-del');
    const st = await getServerDbState();
    const transferred = st.templates.find((t) => t.id === 'tpl-owned-by-temp');
    assert.ok(transferred);
    assert.equal(transferred.ownerCoachId, 'coach-admin');
  });

  it('update-trainee-plan & bulk-group-assign-template enforce access control, return delta payloads, and handle split/tolerance', async () => {
    const dataRoute = (await import('../../app/api/data/route')) as unknown as Record<
      string,
      Handler
    >;
    const { getServerDbState } = await import('../../lib/serverStore');

    // Admin attempt to use Coach Bravo's personal template works (Super Admin), but a third coach must get 403
    const createCoachCRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', adminCookie, {
        action: 'admin-create-coach',
        name: 'Coach Charlie',
        email: 'charlie@tpl.test',
        password: 'Charlie-Pass-1',
        phone: '0509998888',
        inviteCode: 'charlie-code',
      })
    );
    assert.equal(createCoachCRes.status, 200);
    const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<
      string,
      Handler
    >;
    const charlieLoginRes = await sess.POST(
      mkReq('/api/auth/session', 'POST', undefined, {
        action: 'login',
        email: 'charlie@tpl.test',
        password: 'Charlie-Pass-1',
      })
    );
    assert.equal(charlieLoginRes.status, 200);
    const charlieCookie = cookieOf(charlieLoginRes);

    const forbiddenCreateTrainee = await dataRoute.POST(
      mkReq('/api/data', 'POST', charlieCookie, {
        action: 'coach-create-trainee',
        name: 'Probe Trainee',
        email: 'probe@tpl.test',
        phone: '0507776666',
        goal: 'cut',
        templateId: 'tpl-bravo-clean-1',
      })
    );
    assert.equal(forbiddenCreateTrainee.status, 403);

    const grpRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', coachBCookie, {
        action: 'create-group',
        name: 'קבוצת בראבו',
        color: '#22c55e',
      })
    );
    assert.equal(grpRes.status, 200);
    const grpId = (await grpRes.json()).group.id;

    const trRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', coachBCookie, {
        action: 'coach-create-trainee',
        name: 'Bravo Trainee',
        email: 'bravotrainee@tpl.test',
        phone: '0500001111',
        goal: 'חיטוב',
        templateId: 'tpl-bravo-clean-1',
        groupId: grpId,
      })
    );
    assert.equal(trRes.status, 200);
    const createdTrainee = (await trRes.json()).trainee;
    assert.ok(createdTrainee.id);

    // Updating 'rest' plan when enableWorkoutRestSplit is false must return 400
    const restDeniedRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', coachBCookie, {
        action: 'update-trainee-plan',
        traineeId: createdTrainee.id,
        dayType: 'rest',
        tolerancePercent: 10,
        updatedTemplate: createdTrainee.workoutTemplate,
      })
    );
    assert.equal(restDeniedRes.status, 400);

    // Rest bulk assign with enableSplitIfRest & applyTemplateTolerance
    const bulkRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', coachBCookie, {
        action: 'bulk-group-assign-template',
        groupId: grpId,
        templateId: 'tpl-bravo-clean-1',
        dayType: 'rest',
        enableSplitIfRest: true,
        applyTemplateTolerance: true,
      })
    );
    assert.equal(bulkRes.status, 200);
    const bulkJson = await bulkRes.json();
    assert.equal(bulkJson.updatedCount, 1);
    assert.deepEqual(bulkJson.updatedTraineeIds, [createdTrainee.id]);
    assert.equal(bulkJson.enableSplitApplied, true);
    assert.equal(bulkJson.appliedTolerancePercent, 30);

    const st = await getServerDbState();
    const updatedT = st.trainees.find((t) => t.id === createdTrainee.id)!;
    assert.equal(updatedT.enableWorkoutRestSplit, true);
    assert.equal(updatedT.tolerancePercent, 30);

    // update-trainee-plan returns sanitized template and normalizes invalid timeHint
    const planRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', coachBCookie, {
        action: 'update-trainee-plan',
        traineeId: createdTrainee.id,
        dayType: 'workout',
        tolerancePercent: 15,
        updatedTemplate: {
          ...updatedT.workoutTemplate,
          name: 'Updated Coach Plan',
          meals: [
            {
              id: 'meal-1',
              name: 'בוקר מעודכן',
              timeHint: '99:99',
              targets: { calories: 500, protein: 40, carbs: 50, fat: 12 },
            },
          ],
        },
      })
    );
    assert.equal(planRes.status, 200);
    const planJson = await planRes.json();
    assert.equal(planJson.template.name, 'Updated Coach Plan');
    assert.equal(planJson.template.meals[0].timeHint, undefined);
    assert.equal(planJson.tolerancePercent, 15);
  });

  it('mealSlots, resolveTraineeGoalMode, and mealExport helpers prevent calorie loss, split leaks, and cut/bulk negation', async () => {
    const {
      collectDayConsumedItems,
      countLoggedMealsInDay,
      getOrphanedLoggedSlots,
      getCombinedTraineeMealSlots,
      formatMealSlotShortLabel,
      normalizeTemplateFallback,
    } = await import('../../lib/mealSlots');
    const { resolveTraineeGoalMode } = await import('../../lib/aiTraineeContext');
    const { buildMealExportChunk } = await import('../../lib/mealExport');

    const workoutTpl = normalizeTemplateFallback({
      id: 'w1',
      name: 'תפריט מסה 2600',
      dayType: 'workout',
      meals: [{ id: 'm-new', name: 'בוקר חדש', targets: { calories: 400, protein: 30, carbs: 40, fat: 10 } }],
    });
    const restTpl = normalizeTemplateFallback({
      id: 'r1',
      name: 'תפריט מנוחה',
      dayType: 'rest',
      meals: [{ id: 'm-rest', name: 'ארוחת מנוחה', targets: { calories: 300, protein: 25, carbs: 25, fat: 10 } }],
    });

    const dayLog = {
      date: '2026-12-01',
      dayType: 'rest' as const,
      waterCups: 0,
      waterGoal: 8,
      meals: {
        'm-new': {
          mealSlotId: 'm-new',
          updatedAt: '12:00',
          items: [
            {
              id: 'i1',
              name: 'ביצים',
              amount: 2,
              quantity: 2,
              grams: 120,
              unit: 'unit' as const,
              unitLabel: '2 יחידות',
              source: 'catalog' as const,
              macros: { calories: 150, protein: 12, carbs: 1, fat: 10 },
            },
          ],
        },
        'm-old-removed': {
          mealSlotId: 'm-old-removed',
          updatedAt: '13:00',
          items: [
            {
              id: 'i2',
              name: 'שיבולת שועל',
              amount: 50,
              quantity: 1,
              grams: 50,
              unit: 'g' as const,
              unitLabel: '50 גרם',
              source: 'catalog' as const,
              macros: { calories: 190, protein: 7, carbs: 32, fat: 3 },
            },
          ],
        },
        'm-empty-chat-only': {
          mealSlotId: 'm-empty-chat-only',
          updatedAt: '14:00',
          items: [],
          coachFeedback: 'כל הכבוד',
        },
        'm-empty-none': {
          mealSlotId: 'm-empty-none',
          updatedAt: '15:00',
          items: [],
        },
      },
    };

    const items = collectDayConsumedItems(dayLog, workoutTpl);
    assert.equal(items.length, 2);
    assert.equal(countLoggedMealsInDay(dayLog), 2);
    const orphans = getOrphanedLoggedSlots(dayLog, workoutTpl);
    assert.equal(orphans.length, 2);
    assert.ok(orphans.some((o) => o.slot.id === 'm-old-removed'));
    assert.ok(orphans.some((o) => o.slot.id === 'm-empty-chat-only'));
    assert.ok(!orphans.some((o) => o.slot.id === 'm-empty-none'));

    assert.equal(
      getCombinedTraineeMealSlots({ enableWorkoutRestSplit: false, workoutTemplate: workoutTpl, restTemplate: restTpl }).length,
      1
    );
    assert.equal(
      getCombinedTraineeMealSlots({ enableWorkoutRestSplit: true, workoutTemplate: workoutTpl, restTemplate: restTpl }).length,
      2
    );

    assert.equal(
      formatMealSlotShortLabel('ארוחת ביניים (אחר הצהריים)', ['ארוחת ביניים (בוקר)', 'ארוחת ביניים (אחר הצהריים)']),
      'ביניים (אחר הצהריים)'
    );

    // Explicit onboarding goal "חיטוב" must NOT be canceled by workoutTemplate "מסה"
    const goalMode = resolveTraineeGoalMode({
      goal: 'חיטוב',
      currentWeight: 80,
      targetWeight: 72,
      onboarding: {
        completed: true,
        completedAt: '',
        goal: 'חיטוב ומיצוק',
        measurementsCompleted: false,
        dietaryPreferences: [],
        favoriteMustHaveFoods: [],
        dislikedOrAllergies: [],
        eatingChallenges: [],
      },
      workoutTemplate: workoutTpl,
    });
    assert.equal(goalMode.mode, 'cut');

    const fullDayLog = { ...dayLog, waterCups: 0, waterGoal: 8 };
    const baseExportTrainee = {
      id: 't-exp',
      email: 'x@test.com',
      name: 'Export Test',
      avatar: 'E',
      phone: '',
      goal: 'cut',
      currentWeight: 70,
      targetWeight: 68,
      tolerancePercent: 10,
      status: 'active' as const,
      primaryCoachId: 'coach-admin',
      sharedCoachIds: [],
      workoutTemplate: workoutTpl,
      restTemplate: restTpl,
      favoriteFoodIds: [],
      weightHistory: [],
      logs: { '2026-12-01': fullDayLog },
    };

    // mealExport must ignore restTemplate when enableWorkoutRestSplit is false
    const exportNoSplit = buildMealExportChunk(
      { ...baseExportTrainee, enableWorkoutRestSplit: false },
      '2026-12-01',
      '2026-12-01',
      { mode: 'coach', includeAi: false, anonymize: false }
    );
    assert.equal(exportNoSplit.days?.[0]?.targets?.kcal, 400);

    // mealExport uses restTemplate when enableWorkoutRestSplit is true
    const exportWithSplit = buildMealExportChunk(
      { ...baseExportTrainee, enableWorkoutRestSplit: true },
      '2026-12-01',
      '2026-12-01',
      { mode: 'coach', includeAi: false, anonymize: false }
    );
    assert.equal(exportWithSplit.days?.[0]?.targets?.kcal, 300);
  });
});
