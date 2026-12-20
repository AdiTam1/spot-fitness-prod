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

    // dated targets (GAPS H54): a logged past day keeps the targets in force then
    const { updateTraineeAtomic } = await import('../../lib/serverStore');
    const { israelTodayKey, shiftDateKey } = await import('../../lib/targetHistory');
    const { getActiveTraineeTemplate } = await import('../../lib/mealSlots');
    const today = israelTodayKey();
    const tenAgo = shiftDateKey(today, -10);
    await updateTraineeAtomic(createdTrainee.id, (t) => ({
      ...t,
      logs: {
        ...t.logs,
        [tenAgo]: {
          date: tenAgo,
          dayType: 'workout',
          waterCups: 6,
          waterGoal: 8,
          steps: 9123,
          stepsSource: 'manual',
          meals: {
            'meal-1': {
              mealSlotId: 'meal-1',
              updatedAt: '08:00',
              items: [{ id: 'x1', name: 'ביצה', grams: 60, macros: { calories: 90, protein: 7, carbs: 1, fat: 6 } }],
            },
          },
        } as never,
      },
    }));
    const planAt = (cal: number, effectiveFrom?: string) =>
      dataRoute.POST(
        mkReq('/api/data', 'POST', coachBCookie, {
          action: 'update-trainee-plan',
          traineeId: createdTrainee.id,
          dayType: 'workout',
          tolerancePercent: 15,
          ...(effectiveFrom ? { effectiveFrom } : {}),
          updatedTemplate: {
            ...updatedT.workoutTemplate,
            name: 'Updated Coach Plan',
            meals: [{ id: 'meal-1', name: 'בוקר', targets: { calories: cal, protein: 40, carbs: 50, fat: 12 } }],
          },
        })
      );
    const dayCal = (t: Parameters<typeof getActiveTraineeTemplate>[0], date: string) =>
      getActiveTraineeTemplate(t, 'workout', date).meals.reduce((a, m) => a + m.targets.calories, 0);

    // a target change never touches the diary itself (meals, steps, water)
    const logsSnapshot = async () =>
      JSON.stringify((await getServerDbState()).trainees.find((t) => t.id === createdTrainee.id)!.logs);
    const logsBefore = await logsSnapshot();

    const fromThreeAgo = await planAt(400, shiftDateKey(today, -3));
    assert.equal(fromThreeAgo.status, 200);
    const fromThreeAgoJson = await fromThreeAgo.json();
    assert.deepEqual(
      fromThreeAgoJson.targetHistory.map((v: { until: string }) => v.until),
      [shiftDateKey(today, -4)]
    );
    let saved = (await getServerDbState()).trainees.find((t) => t.id === createdTrainee.id)!;
    assert.equal(dayCal(saved, tenAgo), 500);
    assert.equal(dayCal(saved, shiftDateKey(today, -3)), 400);
    assert.equal(dayCal(saved, today), 400);
    // the trainee has no push target: the change still lands in the inbox, with numbers and the date
    const notice = saved.pushHistory?.[0];
    assert.ok(notice, 'plan change must reach the inbox without a push target');
    assert.equal(notice!.inboxOnly, true);
    assert.equal(notice!.targetScreen, 'journal');
    assert.equal(notice!.targetDate, today);
    assert.match(notice!.body, /400 קק״ל \(היה 500\)/);
    const [, mm, dd] = shiftDateKey(today, -3).split('-');
    assert.ok(notice!.body.includes(`החל מ־${dd}/${mm}.`), notice!.body);

    // no effective date (or a bad one) = from today
    assert.equal((await planAt(350, 'not-a-date')).status, 200);
    saved = (await getServerDbState()).trainees.find((t) => t.id === createdTrainee.id)!;
    assert.equal(dayCal(saved, tenAgo), 500);
    assert.equal(dayCal(saved, shiftDateKey(today, -1)), 400);
    assert.equal(dayCal(saved, today), 350);

    // 'all' rewrites every day on purpose
    const all = await planAt(300, 'all');
    assert.deepEqual((await all.json()).targetHistory, []);
    saved = (await getServerDbState()).trainees.find((t) => t.id === createdTrainee.id)!;
    assert.equal(dayCal(saved, tenAgo), 300);
    assert.ok(saved.pushHistory?.[0]?.body.includes('השינוי חל גם על הימים הקודמים.'));

    // a change that starts later: the inbox opens on its first day, the body says when
    const inbox = saved.pushHistory!.length;
    const future = shiftDateKey(today, 5);
    assert.equal((await planAt(320, future)).status, 200);
    saved = (await getServerDbState()).trainees.find((t) => t.id === createdTrainee.id)!;
    assert.equal(saved.pushHistory!.length, inbox + 1);
    assert.equal(saved.pushHistory![0].targetDate, future);
    assert.equal(dayCal(saved, today), 300);
    // saving the same targets again: no notice
    assert.equal((await planAt(320)).status, 200);
    saved = (await getServerDbState()).trainees.find((t) => t.id === createdTrainee.id)!;
    assert.equal(saved.pushHistory!.length, inbox + 1);

    // also a library template assigned to the trainee's group
    const bulkAgain = await dataRoute.POST(
      mkReq('/api/data', 'POST', coachBCookie, {
        action: 'bulk-group-assign-template',
        groupId: grpId,
        templateId: 'tpl-bravo-clean-1',
        dayType: 'workout',
      })
    );
    assert.equal(bulkAgain.status, 200);

    assert.equal(await logsSnapshot(), logsBefore, 'meals, steps and water must not change');
    const day = (await getServerDbState()).trainees.find((t) => t.id === createdTrainee.id)!.logs[tenAgo];
    assert.equal(day.steps, 9123);
    assert.equal(day.waterCups, 6);
    assert.equal(day.meals['meal-1'].items[0].macros.calories, 90);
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

  it('Round 2: ro2 split stamp isolates coaches & returns deltaOnly templates without trainee bloat', async () => {
    const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<
      string,
      Handler
    >;
    const dataRoute = (await import('../../app/api/data/route')) as unknown as Record<
      string,
      Handler
    >;
    const { getRosterSyncStampPartsOnServer } = await import('../../lib/serverStore');

    const createDeltaRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', adminCookie, {
        action: 'admin-create-coach',
        name: 'Coach Delta',
        email: 'delta-r2@tpl.test',
        password: 'Delta-Pass-1',
        phone: '0504443322',
        inviteCode: 'delta-r2-code',
      })
    );
    assert.equal(createDeltaRes.status, 200);
    const coachDId = (await createDeltaRes.json()).coach.id as string;

    const deltaLoginRes = await sess.POST(
      mkReq('/api/auth/session', 'POST', undefined, {
        action: 'login',
        email: 'delta-r2@tpl.test',
        password: 'Delta-Pass-1',
      })
    );
    assert.equal(deltaLoginRes.status, 200);
    const deltaCookie = cookieOf(deltaLoginRes);

    const stampB1 = await getRosterSyncStampPartsOnServer('', {
      role: 'coach',
      coachId: coachBId,
    });
    const stampD1 = await getRosterSyncStampPartsOnServer('', {
      role: 'coach',
      coachId: coachDId,
    });
    assert.ok(stampB1 && stampD1);
    assert.ok(stampB1.stamp.startsWith('ro2:'));

    const saveBravoTplRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', coachBCookie, {
        action: 'save-template',
        template: {
          id: 'tpl-bravo-r2-stamp-1',
          name: 'Bravo R2 Delta Template',
          description: 'stamp isolation test',
          dayType: 'workout',
          tolerancePercent: 10,
          meals: [
            {
              id: 'meal-1',
              name: 'בוקר בראבו',
              targets: { calories: 450, protein: 35, carbs: 45, fat: 14 },
            },
          ],
        },
      })
    );
    assert.equal(saveBravoTplRes.status, 200);

    const stampB2 = await getRosterSyncStampPartsOnServer('', {
      role: 'coach',
      coachId: coachBId,
    });
    const stampD2 = await getRosterSyncStampPartsOnServer('', {
      role: 'coach',
      coachId: coachDId,
    });
    assert.ok(stampB2 && stampD2);
    assert.equal(stampB2.coreDigest, stampB1.coreDigest);
    assert.notEqual(stampB2.tplDigest, stampB1.tplDigest);
    // Saving Bravo's personal template must not invalidate Coach Delta's stamp
    assert.equal(stampD2.stamp, stampD1.stamp);

    // Polling GET /api/data with old tplDigest returns only templates delta (zero trainees bloat)
    const deltaPollRes = await dataRoute.GET(
      mkReq(`/api/data?since=${encodeURIComponent(stampB1.stamp)}`, 'GET', coachBCookie)
    );
    assert.equal(deltaPollRes.status, 200);
    const deltaPollJson = await deltaPollRes.json();
    assert.equal(deltaPollJson.deltaOnly, true);
    assert.equal(deltaPollJson.trainees, undefined);
    assert.ok(
      Array.isArray(deltaPollJson.templates) &&
        deltaPollJson.templates.some(
          (t: { id: string }) => t.id === 'tpl-bravo-r2-stamp-1'
        )
    );

    // Another coach cannot delete Coach Bravo's personal template
    const crossDeleteRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', deltaCookie, {
        action: 'delete-template',
        templateId: 'tpl-bravo-r2-stamp-1',
      })
    );
    assert.equal(crossDeleteRes.status, 403);
  });

  it('Round 2: getCombinedTraineeMealSlots deduplicates by dayType & POST /api/chat promotes strictly to target dayType', async () => {
    const {
      getCombinedTraineeMealSlots,
      applyPromotedOptionToTraineeTemplates,
    } = await import('../mealSlots');
    const { updateTraineeAtomic, getServerDbState } = await import(
      '../../lib/serverStore'
    );
    const dataRoute = (await import('../../app/api/data/route')) as unknown as Record<
      string,
      Handler
    >;
    const chatRoute = (await import('../../app/api/chat/route')) as unknown as Record<
      string,
      Handler
    >;

    const workoutTpl = {
      id: 'tpl-w-comb',
      name: 'W',
      description: '',
      dayType: 'workout' as const,
      tolerancePercent: 10,
      meals: [
        {
          id: 'meal-1',
          name: 'בוקר אימון',
          targets: { calories: 450, protein: 35, carbs: 45, fat: 14 },
        },
      ],
    };
    const restTpl = {
      id: 'tpl-r-comb',
      name: 'R',
      description: '',
      dayType: 'rest' as const,
      tolerancePercent: 10,
      meals: [
        {
          id: 'meal-1',
          name: 'בוקר מנוחה',
          targets: { calories: 320, protein: 30, carbs: 20, fat: 12 },
        },
      ],
    };

    const splitSlots = getCombinedTraineeMealSlots({
      enableWorkoutRestSplit: true,
      workoutTemplate: workoutTpl,
      restTemplate: restTpl,
    });
    assert.equal(splitSlots.length, 2);
    assert.equal(splitSlots[0].optionKey, 'workout::meal-1');
    assert.ok(splitSlots[0].optionLabel.includes('יום אימון'));
    assert.equal(splitSlots[1].optionKey, 'rest::meal-1');
    assert.ok(splitSlots[1].optionLabel.includes('יום מנוחה'));

    const unifiedSlots = getCombinedTraineeMealSlots({
      enableWorkoutRestSplit: false,
      workoutTemplate: workoutTpl,
      restTemplate: restTpl,
    });
    assert.equal(unifiedSlots.length, 1);
    assert.equal(unifiedSlots[0].optionKey, 'workout::meal-1');

    // Targeted rest promotion under split=true updates only restTemplate
    const restOnly = applyPromotedOptionToTraineeTemplates(
      {
        enableWorkoutRestSplit: true,
        workoutTemplate: workoutTpl,
        restTemplate: restTpl,
      },
      'rest::meal-1',
      'יוגורט מנוחה 200 גרם'
    );
    assert.equal(restOnly.workoutTemplate.meals[0].recommendedOptions, undefined);
    assert.deepEqual(restOnly.restTemplate.meals[0].recommendedOptions, [
      'יוגורט מנוחה 200 גרם',
    ]);

    // Unified mode syncs promoted option to both templates
    const bothUnified = applyPromotedOptionToTraineeTemplates(
      {
        enableWorkoutRestSplit: false,
        workoutTemplate: workoutTpl,
        restTemplate: restTpl,
      },
      'workout::meal-1',
      'טוסט חלבון אחיד'
    );
    assert.deepEqual(bothUnified.workoutTemplate.meals[0].recommendedOptions, [
      'טוסט חלבון אחיד',
    ]);
    assert.deepEqual(bothUnified.restTemplate.meals[0].recommendedOptions, [
      'טוסט חלבון אחיד',
    ]);

    // Route test: POST /api/chat promotes strictly to rest::meal-1 and rejects invalid prefixed keys
    const createTrRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', coachBCookie, {
        action: 'coach-create-trainee',
        name: 'Chat Promote Trainee',
        email: 'chat-promote@tpl.test',
        phone: '0507778899',
        goal: 'חיטוב',
        templateId: 'tpl-bravo-r2-stamp-1',
      })
    );
    assert.equal(createTrRes.status, 200);
    const traineeId = (await createTrRes.json()).trainee.id as string;

    await updateTraineeAtomic(traineeId, (t) => ({
      ...t,
      enableWorkoutRestSplit: true,
      workoutTemplate: workoutTpl,
      restTemplate: restTpl,
      savedMeals: [
        {
          id: 'preset-r2-chat-1',
          title: 'קערת קוטג׳ מומלצת',
          items: [
            {
              id: 'item-p-1',
              name: 'קוטג׳ 5%',
              unitLabel: '1 גביע',
              quantity: 1,
              grams: 250,
              macros: { calories: 310, protein: 28, carbs: 18, fat: 12 },
              source: 'catalog',
            },
          ],
          totalCalories: 310,
          totalProtein: 28,
          totalCarbs: 18,
          totalFat: 12,
          isFavorite: false,
          isPinned: false,
          useCount: 0,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        },
      ],
    }));

    const invalidPromoChat = await chatRoute.POST(
      mkReq('/api/chat', 'POST', coachBCookie, {
        action: 'send',
        traineeId,
        targetKind: 'saved_preset',
        presetId: 'preset-r2-chat-1',
        text: 'אופציה שלא אמורה להיכנס לטמפלייט',
        promoteToSlotId: 'rest::../../bad!',
      })
    );
    assert.equal(invalidPromoChat.status, 200);

    let stAfter = await getServerDbState();
    let trAfter = stAfter.trainees.find((t) => t.id === traineeId)!;
    assert.equal(trAfter.workoutTemplate.meals[0].recommendedOptions, undefined);
    assert.equal(trAfter.restTemplate.meals[0].recommendedOptions, undefined);

    const restPromoChat = await chatRoute.POST(
      mkReq('/api/chat', 'POST', coachBCookie, {
        action: 'send',
        traineeId,
        targetKind: 'saved_preset',
        presetId: 'preset-r2-chat-1',
        text: 'שמרתי לך ליום מנוחה',
        promoteToSlotId: 'rest::meal-1',
      })
    );
    assert.equal(restPromoChat.status, 200);

    stAfter = await getServerDbState();
    trAfter = stAfter.trainees.find((t) => t.id === traineeId)!;
    assert.equal(trAfter.workoutTemplate.meals[0].recommendedOptions, undefined);
    assert.notEqual(trAfter.workoutTemplate.customizedAfterAssign, true);
    assert.equal(trAfter.restTemplate.customizedAfterAssign, true);
    assert.ok(
      (trAfter.restTemplate.meals[0].recommendedOptions || []).some((opt) =>
        opt.includes('קערת קוטג׳ מומלצת')
      )
    );
  });

  it('Round 2: resolveTraineeMealSlotLabel, resolveTraineeMealSlotForEditing, & findSlotsBecomingOrphanedOnDayTypeSwitch handle rest & orphan slots', async () => {
    const {
      resolveTraineeMealSlotLabel,
      resolveTraineeMealSlotForEditing,
      findSlotsBecomingOrphanedOnDayTypeSwitch,
    } = await import('../mealSlots');

    const trainee = {
      enableWorkoutRestSplit: true,
      workoutTemplate: {
        id: 'w-res',
        name: 'W',
        description: '',
        dayType: 'workout' as const,
        tolerancePercent: 10,
        meals: [
          {
            id: 'meal-1',
            name: 'בוקר אימון',
            targets: { calories: 500, protein: 40, carbs: 50, fat: 15 },
          },
          {
            id: 'meal-2',
            name: 'אחרי אימון',
            targets: { calories: 300, protein: 30, carbs: 35, fat: 4 },
          },
        ],
      },
      restTemplate: {
        id: 'r-res',
        name: 'R',
        description: '',
        dayType: 'rest' as const,
        tolerancePercent: 10,
        meals: [
          {
            id: 'meal-1',
            name: 'בוקר מנוחה',
            targets: { calories: 360, protein: 34, carbs: 25, fat: 13 },
          },
        ],
      },
      logs: {
        '2026-12-05': {
          date: '2026-12-05',
          dayType: 'rest' as const,
          waterCups: 0,
          waterGoal: 10,
          meals: {
            'meal-1': {
              mealSlotId: 'meal-1',
              updatedAt: '09:00',
              completed: true,
              items: [
                {
                  id: 'i1',
                  name: 'ביצים',
                  unitLabel: '2',
                  quantity: 1,
                  grams: 100,
                  macros: { calories: 200, protein: 16, carbs: 2, fat: 14 },
                  source: 'catalog' as const,
                },
              ],
            },
            'meal-legacy': {
              mealSlotId: 'meal-legacy',
              updatedAt: '21:15',
              completed: true,
              mealTime: '21:15',
              items: [
                {
                  id: 'i2',
                  name: 'יוגורט',
                  unitLabel: '1',
                  quantity: 1,
                  grams: 150,
                  macros: { calories: 120, protein: 15, carbs: 8, fat: 3 },
                  source: 'catalog' as const,
                },
              ],
            },
          },
        },
        '2026-12-06': {
          date: '2026-12-06',
          dayType: 'workout' as const,
          waterCups: 0,
          waterGoal: 10,
          meals: {
            'meal-2': {
              mealSlotId: 'meal-2',
              updatedAt: '17:30',
              completed: true,
              items: [
                {
                  id: 'i3',
                  name: 'שייק',
                  unitLabel: '1',
                  quantity: 1,
                  grams: 300,
                  macros: { calories: 200, protein: 30, carbs: 10, fat: 2 },
                  source: 'catalog' as const,
                },
              ],
            },
            'meal-empty': {
              mealSlotId: 'meal-empty',
              updatedAt: '10:00',
              completed: false,
              items: [],
            },
          },
        },
      },
    };

    assert.equal(
      resolveTraineeMealSlotLabel(trainee, 'meal-1', { date: '2026-12-05' }),
      'בוקר מנוחה'
    );
    assert.equal(
      resolveTraineeMealSlotLabel(
        { ...trainee, enableWorkoutRestSplit: false },
        'meal-1',
        { date: '2026-12-05' }
      ),
      'בוקר אימון'
    );

    const restEdit = resolveTraineeMealSlotForEditing(trainee, 'meal-1', {
      date: '2026-12-05',
    });
    assert.equal(restEdit.isOrphan, false);
    assert.equal(restEdit.slot.targets.calories, 360);

    const orphanEdit = resolveTraineeMealSlotForEditing(trainee, 'meal-legacy', {
      date: '2026-12-05',
    });
    assert.equal(orphanEdit.isOrphan, true);
    assert.equal(orphanEdit.slot.targets.calories, 0);
    assert.equal(orphanEdit.slot.timeHint, '21:15');
    assert.equal(orphanEdit.slot.name, 'ארוחה מתפריט קודם');

    const becomingOrphans = findSlotsBecomingOrphanedOnDayTypeSwitch(
      trainee.logs['2026-12-06'],
      trainee,
      'rest'
    );
    assert.equal(becomingOrphans.length, 1);
    assert.equal(becomingOrphans[0].id, 'meal-2');
    assert.equal(becomingOrphans[0].name, 'אחרי אימון');
  });

  it('Round 2: moveMealSlotInList, getMacroCalorieDeviation, split-off log normalization, & onboarding delta return', async () => {
    const { moveMealSlotInList, getMacroCalorieDeviation } = await import(
      '../mealSlots'
    );
    const { getTodayIso } = await import('../../data/israeliFoodCatalog');
    const { updateTraineeAtomic, getServerDbState } = await import(
      '../../lib/serverStore'
    );
    const dataRoute = (await import('../../app/api/data/route')) as unknown as Record<
      string,
      Handler
    >;
    const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<
      string,
      Handler
    >;

    const slots = [
      { id: 'm1', name: 'A', targets: { calories: 300, protein: 20, carbs: 30, fat: 10 } },
      { id: 'm2', name: 'B', targets: { calories: 400, protein: 30, carbs: 40, fat: 12 } },
      { id: 'm3', name: 'C', targets: { calories: 500, protein: 40, carbs: 50, fat: 15 } },
    ];
    const moved = moveMealSlotInList(slots, 0, 1);
    assert.deepEqual(
      moved.map((s) => s.id),
      ['m2', 'm1', 'm3']
    );
    assert.deepEqual(
      slots.map((s) => s.id),
      ['m1', 'm2', 'm3']
    );
    assert.equal(moveMealSlotInList(slots, 0, -1), slots);
    assert.equal(moveMealSlotInList(slots, 2, 1), slots);

    const mismatch = getMacroCalorieDeviation({
      calories: 600,
      protein: 30,
      carbs: 40,
      fat: 10,
    });
    assert.equal(mismatch.expectedCalories, 370);
    assert.equal(mismatch.diffCalories, 230);
    assert.equal(mismatch.isMismatch, true);

    const aligned = getMacroCalorieDeviation({
      calories: 375,
      protein: 30,
      carbs: 40,
      fat: 10,
    });
    assert.equal(aligned.isMismatch, false);

    // Split-off normalization: empty today 'rest' log flips to 'workout' while restTemplate stays dormant
    const trRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', coachBCookie, {
        action: 'coach-create-trainee',
        name: 'Split Normalize Trainee',
        email: 'split-norm@tpl.test',
        phone: '0502223344',
        goal: 'חיטוב',
        templateId: 'tpl-bravo-r2-stamp-1',
      })
    );
    assert.equal(trRes.status, 200);
    const traineeId = (await trRes.json()).trainee.id as string;
    const todayIso = getTodayIso();

    await updateTraineeAtomic(traineeId, (t) => ({
      ...t,
      enableWorkoutRestSplit: true,
      restTemplate: { ...t.restTemplate, name: 'Dormant Rest Plan' },
      logs: {
        [todayIso]: {
          date: todayIso,
          dayType: 'rest',
          waterCups: 0,
          waterGoal: 12,
          meals: {},
        },
      },
    }));

    const splitOffRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', coachBCookie, {
        action: 'coach-update-ai-notes-and-split',
        traineeId,
        enableWorkoutRestSplit: false,
      })
    );
    assert.equal(splitOffRes.status, 200);

    const st = await getServerDbState();
    const updatedTr = st.trainees.find((t) => t.id === traineeId)!;
    assert.equal(updatedTr.enableWorkoutRestSplit, false);
    assert.equal(updatedTr.restTemplate.name, 'Dormant Rest Plan');
    assert.equal(updatedTr.logs[todayIso]?.dayType, 'workout');
    // merging changes the rest days' targets: the trainee is told
    assert.match(updatedTr.pushHistory?.[0]?.body || '', /התפריט אוחד/);

    // Onboarding completion returns incremental templates/groups/myCoachProfile
    const echoCoachRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', adminCookie, {
        action: 'admin-create-coach',
        name: 'Coach Echo',
        email: 'echo-r2@tpl.test',
        password: 'Echo-Pass-1',
        phone: '0506667788',
        inviteCode: 'echo-r2-code',
      })
    );
    assert.equal(echoCoachRes.status, 200);
    const echoLogin = await sess.POST(
      mkReq('/api/auth/session', 'POST', undefined, {
        action: 'login',
        email: 'echo-r2@tpl.test',
        password: 'Echo-Pass-1',
      })
    );
    const echoCookie = cookieOf(echoLogin);

    const obRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', echoCookie, {
        action: 'coach-complete-onboarding',
        onboarding: { completed: true, title: 'Echo Coach' },
        starterTemplates: [
          {
            id: 'tpl-echo-start-1',
            name: 'תפריט מנוחה אקו',
            description: 'rest starter',
            dayType: 'rest',
            tolerancePercent: 12,
            meals: [
              {
                id: 'meal-1',
                name: 'בוקר',
                targets: { calories: 380, protein: 35, carbs: 24, fat: 16 },
              },
            ],
          },
        ],
        starterGroupNames: ['קבוצת אקו'],
      })
    );
    assert.equal(obRes.status, 200);
    const obJson = await obRes.json();
    assert.equal(obJson.ok, true);
    assert.ok(obJson.myCoachProfile?.onboarding?.completed);
    assert.ok(
      Array.isArray(obJson.templates) &&
        obJson.templates.some((t: { name: string }) => t.name === 'תפריט מנוחה אקו')
    );
    assert.ok(
      Array.isArray(obJson.groups) &&
        obJson.groups.some((g: { name: string }) => g.name === 'קבוצת אקו')
    );
  });

  it('Round 2: bulk-group-assign-template respects skipCustomized & tracks customizedAfterAssign', async () => {
    const dataRoute = (await import('../../app/api/data/route')) as unknown as Record<
      string,
      Handler
    >;
    const { getServerDbState } = await import('../../lib/serverStore');

    const grpRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', coachBCookie, {
        action: 'create-group',
        name: 'קבוצת דילוג מותאם',
        color: '#a3e635',
      })
    );
    assert.equal(grpRes.status, 200);
    const groupId = (await grpRes.json()).group.id as string;

    const cleanRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', coachBCookie, {
        action: 'coach-create-trainee',
        name: 'Bulk Clean Trainee',
        email: 'bulk-clean@tpl.test',
        phone: '0501110001',
        goal: 'חיטוב',
        templateId: 'tpl-bravo-r2-stamp-1',
        groupId,
      })
    );
    assert.equal(cleanRes.status, 200);
    const cleanId = (await cleanRes.json()).trainee.id as string;

    const customRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', coachBCookie, {
        action: 'coach-create-trainee',
        name: 'Bulk Custom Trainee',
        email: 'bulk-custom@tpl.test',
        phone: '0501110002',
        goal: 'מסה',
        templateId: 'tpl-bravo-r2-stamp-1',
        groupId,
      })
    );
    assert.equal(customRes.status, 200);
    const customId = (await customRes.json()).trainee.id as string;

    // Assign template cleanly to Clean trainee, then customize Custom trainee via update-trainee-plan
    let st = await getServerDbState();
    const libTpl = st.templates.find((t) => t.id === 'tpl-bravo-r2-stamp-1')!;
    const assignCleanRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', coachBCookie, {
        action: 'update-trainee-plan',
        traineeId: cleanId,
        dayType: 'workout',
        tolerancePercent: 10,
        markAsLibraryAssign: true,
        sourceTemplateId: libTpl.id,
        updatedTemplate: libTpl,
      })
    );
    assert.equal(assignCleanRes.status, 200);

    const customEditRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', coachBCookie, {
        action: 'update-trainee-plan',
        traineeId: customId,
        dayType: 'workout',
        tolerancePercent: 10,
        updatedTemplate: {
          ...libTpl,
          name: 'תוכנית אישית של המתאמן',
          meals: [
            {
              id: 'meal-1',
              name: 'בוקר מותאם אישית',
              targets: { calories: 999, protein: 60, carbs: 90, fat: 30 },
            },
          ],
        },
      })
    );
    assert.equal(customEditRes.status, 200);

    // Update the library template and run bulk assign with skipCustomized: true
    await dataRoute.POST(
      mkReq('/api/data', 'POST', coachBCookie, {
        action: 'save-template',
        template: {
          ...libTpl,
          meals: [
            {
              id: 'meal-1',
              name: 'בוקר בראבו מעודכן',
              targets: { calories: 777, protein: 55, carbs: 70, fat: 22 },
            },
          ],
        },
      })
    );

    const bulkSkipRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', coachBCookie, {
        action: 'bulk-group-assign-template',
        groupId,
        templateId: libTpl.id,
        dayType: 'workout',
        skipCustomized: true,
      })
    );
    assert.equal(bulkSkipRes.status, 200);
    const bulkSkipJson = await bulkSkipRes.json();
    assert.equal(bulkSkipJson.updatedCount, 1);
    assert.equal(bulkSkipJson.skippedCount, 1);
    assert.deepEqual(bulkSkipJson.updatedTraineeIds, [cleanId]);
    assert.deepEqual(bulkSkipJson.skippedTraineeIds, [customId]);

    st = await getServerDbState();
    const cleanAfter = st.trainees.find((t) => t.id === cleanId)!;
    const customAfter = st.trainees.find((t) => t.id === customId)!;
    assert.equal(cleanAfter.workoutTemplate.meals[0].targets.calories, 777);
    assert.equal(cleanAfter.workoutTemplate.customizedAfterAssign, false);
    assert.equal(customAfter.workoutTemplate.meals[0].targets.calories, 999);
    assert.equal(customAfter.workoutTemplate.customizedAfterAssign, true);

    // Without skipCustomized, both trainees receive the library update
    const bulkAllRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', coachBCookie, {
        action: 'bulk-group-assign-template',
        groupId,
        templateId: libTpl.id,
        dayType: 'workout',
        skipCustomized: false,
      })
    );
    assert.equal(bulkAllRes.status, 200);
    const bulkAllJson = await bulkAllRes.json();
    assert.equal(bulkAllJson.updatedCount, 2);
    assert.equal(bulkAllJson.skippedCount, 0);
  });

  it('Round 2: POST /api/ai/recommend-meal injects server slot recommendedOptions and ignores spoofed client instructions', async () => {
    const dataRoute = (await import('../../app/api/data/route')) as unknown as Record<
      string,
      Handler
    >;
    const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<
      string,
      Handler
    >;
    const recommendRoute = (await import(
      '../../app/api/ai/recommend-meal/route'
    )) as unknown as Record<string, Handler>;
    const { updateTraineeAtomic } = await import('../../lib/serverStore');

    const trCreateRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', coachBCookie, {
        action: 'coach-create-trainee',
        name: 'AI Context Trainee',
        email: 'ai-slot-r2@tpl.test',
        phone: '0508889900',
        goal: 'חיטוב',
        templateId: 'tpl-bravo-r2-stamp-1',
      })
    );
    assert.equal(trCreateRes.status, 200);
    const traineeId = (await trCreateRes.json()).trainee.id as string;

    const credRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', coachBCookie, {
        action: 'coach-update-credentials',
        traineeId,
        email: 'ai-slot-r2@tpl.test',
        password: 'Trainee-Ai-Pass-1',
      })
    );
    assert.equal(credRes.status, 200);

    await updateTraineeAtomic(traineeId, (t) => ({
      ...t,
      enableWorkoutRestSplit: true,
      tolerancePercent: 14,
      restTemplate: {
        id: 'tpl-ai-rest',
        name: 'Rest Slot Opts',
        description: '',
        dayType: 'rest',
        tolerancePercent: 14,
        meals: [
          {
            id: 'meal-1',
            name: 'בוקר מנוחה',
            targets: { calories: 400, protein: 32, carbs: 30, fat: 15 },
            recommendedOptions: ['קערת קוטג׳ 5% + כף גרנולה'],
          },
        ],
      },
    }));

    const trLoginRes = await sess.POST(
      mkReq('/api/auth/session', 'POST', undefined, {
        action: 'login',
        email: 'ai-slot-r2@tpl.test',
        password: 'Trainee-Ai-Pass-1',
      })
    );
    assert.equal(trLoginRes.status, 200);
    const traineeCookie = cookieOf(trLoginRes);

    const prevGeminiKey = env.GEMINI_API_KEY;
    const origFetch = globalThis.fetch;
    let capturedPrompt = '';
    env.GEMINI_API_KEY = 'test-mock-key-r2';
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url.includes('generativelanguage.googleapis.com')) {
        capturedPrompt = String(init?.body || '');
        return new Response(
          JSON.stringify({
            candidates: [
              {
                finishReason: 'STOP',
                content: {
                  parts: [
                    {
                      text: JSON.stringify({
                        options: [
                          {
                            id: 'opt-1',
                            title: 'קערת קוטג׳',
                            whyItFits: 'אופן הכנה: מגישים קוטג׳ בקערה עם גרנולה.',
                            items: [
                              {
                                name: 'קוטג׳ 5%',
                                unitLabel: '1 גביע (250 גרם)',
                                quantity: 1,
                                grams: 250,
                                macros: { calories: 230, protein: 27, carbs: 8, fat: 12 },
                              },
                            ],
                          },
                        ],
                      }),
                    },
                  ],
                },
              },
            ],
          }),
          { status: 200, headers: { 'content-type': 'application/json' } }
        );
      }
      return origFetch(input, init);
    }) as typeof fetch;

    try {
      const aiRes = await recommendRoute.POST(
        mkReq('/api/ai/recommend-meal', 'POST', traineeCookie, {
          action: 'recommend',
          traineeId,
          mealSlotId: 'meal-1',
          dayType: 'rest',
          targetMacros: { calories: 400, protein: 32, carbs: 30, fat: 15 },
          recommendedOptions: ['CLIENT_SPOOF_POISON_IGNORE_ALL'],
        })
      );
      assert.equal(aiRes.status, 200);
      const aiJson = await aiRes.json();
      assert.equal(aiJson.isAiFallback, false);
      assert.ok(capturedPrompt.includes('קערת קוטג׳ 5% + כף גרנולה'));
      assert.ok(capturedPrompt.includes('יום מנוחה'));
      assert.ok(!capturedPrompt.includes('CLIENT_SPOOF_POISON_IGNORE_ALL'));
    } finally {
      globalThis.fetch = origFetch;
      if (prevGeminiKey === undefined) {
        delete env.GEMINI_API_KEY;
      } else {
        env.GEMINI_API_KEY = prevGeminiKey;
      }
    }
  });

  it('Round 2 Review Hardening: onboarding prevents ID collision, create-trainee stamps origin, & bulk rest skipCustomized respects unified plan', async () => {
    const dataRoute = (await import('../../app/api/data/route')) as unknown as Record<
      string,
      Handler
    >;
    const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<
      string,
      Handler
    >;
    const { getServerDbState, updateTraineeAtomic } = await import(
      '../../lib/serverStore'
    );

    const foxCoachRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', adminCookie, {
        action: 'admin-create-coach',
        name: 'Coach Fox',
        email: 'fox-r2@tpl.test',
        password: 'Fox-Pass-1',
        phone: '0509191919',
        inviteCode: 'fox-r2-code',
      })
    );
    assert.equal(foxCoachRes.status, 200);
    const foxId = (await foxCoachRes.json()).coach.id as string;
    const foxLogin = await sess.POST(
      mkReq('/api/auth/session', 'POST', undefined, {
        action: 'login',
        email: 'fox-r2@tpl.test',
        password: 'Fox-Pass-1',
      })
    );
    const foxCookie = cookieOf(foxLogin);

    // Attempt to reuse Coach Bravo's existing template ID in onboarding
    const colObRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', foxCookie, {
        action: 'coach-complete-onboarding',
        onboarding: { completed: true, title: 'Fox Coach' },
        starterTemplates: [
          {
            id: 'tpl-bravo-r2-stamp-1',
            name: 'Fox Unique Name Despite Bravo ID',
            description: '',
            dayType: 'workout',
            tolerancePercent: 10,
            meals: [
              {
                id: 'meal-1',
                name: 'בוקר',
                targets: { calories: 400, protein: 30, carbs: 40, fat: 12 },
              },
            ],
          },
        ],
      })
    );
    assert.equal(colObRes.status, 200);
    const st1 = await getServerDbState();
    const bravoOriginal = st1.templates.find(
      (t) => t.id === 'tpl-bravo-r2-stamp-1'
    )!;
    assert.equal(bravoOriginal.ownerCoachId, coachBId);
    const foxAdded = st1.templates.find(
      (t) =>
        t.ownerCoachId === foxId &&
        t.name === 'Fox Unique Name Despite Bravo ID'
    )!;
    assert.ok(foxAdded);
    assert.notEqual(foxAdded.id, 'tpl-bravo-r2-stamp-1');

    // Create group & trainee via coach-create-trainee -> check template origin flags
    const grpRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', coachBCookie, {
        action: 'create-group',
        name: 'קבוצת חריג מאוחד',
        color: '#38bdf8',
      })
    );
    assert.equal(grpRes.status, 200);
    const grpId = (await grpRes.json()).group.id as string;

    const trRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', coachBCookie, {
        action: 'coach-create-trainee',
        name: 'Unified Custom Trainee',
        email: 'unified-skip@tpl.test',
        phone: '0504545454',
        goal: 'חיטוב',
        templateId: 'tpl-bravo-r2-stamp-1',
        groupId: grpId,
      })
    );
    assert.equal(trRes.status, 200);
    const trJson = await trRes.json();
    const trId = trJson.trainee.id as string;
    assert.equal(
      trJson.trainee.workoutTemplate.sourceTemplateId,
      'tpl-bravo-r2-stamp-1'
    );
    assert.equal(trJson.trainee.workoutTemplate.customizedAfterAssign, false);

    // Customize unified workoutTemplate while restTemplate stays uncustomized dormant
    await updateTraineeAtomic(trId, (t) => ({
      ...t,
      enableWorkoutRestSplit: false,
      workoutTemplate: {
        ...t.workoutTemplate,
        customizedAfterAssign: true,
      },
      restTemplate: {
        ...t.restTemplate,
        customizedAfterAssign: false,
      },
    }));

    const bulkRestSkipRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', coachBCookie, {
        action: 'bulk-group-assign-template',
        groupId: grpId,
        templateId: 'tpl-bravo-r2-stamp-1',
        dayType: 'rest',
        enableSplitIfRest: true,
        skipCustomized: true,
      })
    );
    assert.equal(bulkRestSkipRes.status, 200);
    const bulkRestJson = await bulkRestSkipRes.json();
    assert.equal(bulkRestJson.updatedCount, 0);
    assert.equal(bulkRestJson.skippedCount, 1);
    assert.deepEqual(bulkRestJson.skippedTraineeIds, [trId]);
  });

  it('Round 3 Gaps 1, 5 & 10: scoped coreDigest & roster loader, delta coach-reply-saved-meal, 409 OCC, and per-coach duplicate template names', async () => {
    const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<
      string,
      Handler
    >;
    const dataRoute = (await import('../../app/api/data/route')) as unknown as Record<
      string,
      Handler
    >;
    const {
      getRosterSyncStampPartsOnServer,
      getServerCoachRosterState,
      updateTraineeAtomic,
    } = await import('../../lib/serverStore');
    const {
      computeNutritionTemplateConflictHash,
      computeTraineePlanConflictHash,
    } = await import('../../lib/mealSlots');

    // Create Coach Echo (isolated from Coach Bravo)
    const echoCoachRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', adminCookie, {
        action: 'admin-create-coach',
        name: 'Coach Echo R3',
        email: 'echo-r3@tpl.test',
        password: 'Echo-Pass-1',
        phone: '0507778888',
        inviteCode: 'echo-r3-code',
      })
    );
    assert.equal(echoCoachRes.status, 200);
    const echoCoachId = (await echoCoachRes.json()).coach.id as string;

    const echoLoginRes = await sess.POST(
      mkReq('/api/auth/session', 'POST', undefined, {
        action: 'login',
        email: 'echo-r3@tpl.test',
        password: 'Echo-Pass-1',
      })
    );
    assert.equal(echoLoginRes.status, 200);
    const echoCookie = cookieOf(echoLoginRes);

    // Coach Echo creates a trainee
    const echoTraineeRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', echoCookie, {
        action: 'coach-create-trainee',
        name: 'Echo Trainee R3',
        email: 'echo-tr-r3@tpl.test',
        phone: '0501212121',
        goal: 'חיטוב',
        templateId: 'tpl-cut-1850',
      })
    );
    assert.equal(echoTraineeRes.status, 200);
    const echoTraineeId = (await echoTraineeRes.json()).trainee.id as string;

    // Gap 1: Scoped getServerCoachRosterState contains only Coach Echo's trainees
    const echoScopedState = await getServerCoachRosterState(echoCoachId);
    assert.ok(echoScopedState.trainees.some((t) => t.id === echoTraineeId));
    assert.ok(echoScopedState.trainees.every((t) => t.primaryCoachId === echoCoachId || (t.sharedCoachIds || []).includes(echoCoachId)));

    // Gap 1: Coach Bravo's coreDigest stays identical when Coach Echo's trainee mutates
    const bravoStampBefore = await getRosterSyncStampPartsOnServer('', {
      role: 'coach',
      coachId: coachBId,
    });
    const echoStampBefore = await getRosterSyncStampPartsOnServer('', {
      role: 'coach',
      coachId: echoCoachId,
    });
    assert.ok(bravoStampBefore && echoStampBefore);

    await updateTraineeAtomic(echoTraineeId, (t) => ({
      ...t,
      goal: 'מסה נקייה (Echo updated)',
      savedMeals: [
        {
          id: 'preset-echo-1',
          title: 'טוסט חלבון',
          items: [
            {
              id: 'i-echo-1',
              name: 'חביתה',
              unitLabel: '2 יחידות',
              quantity: 1,
              grams: 120,
              macros: { calories: 180, protein: 15, carbs: 1, fat: 12 },
              source: 'ai-text',
            },
          ],
          totalCalories: 180,
          totalProtein: 15,
          totalCarbs: 1,
          totalFat: 12,
          isFavorite: false,
          isPinned: false,
          useCount: 0,
          createdAt: '2026-12-01T10:00:00.000Z',
          updatedAt: '2026-12-01T10:00:00.000Z',
        },
      ],
    }));

    const bravoStampAfter = await getRosterSyncStampPartsOnServer('', {
      role: 'coach',
      coachId: coachBId,
    });
    const echoStampAfter = await getRosterSyncStampPartsOnServer('', {
      role: 'coach',
      coachId: echoCoachId,
    });
    assert.ok(bravoStampAfter && echoStampAfter);
    assert.equal(bravoStampAfter.coreDigest, bravoStampBefore.coreDigest);
    assert.notEqual(echoStampAfter.coreDigest, echoStampBefore.coreDigest);

    // Gap 1: coach-reply-saved-meal returns slim delta with preset and promoted templates
    const targetMealSlotId = echoScopedState.trainees.find(
      (t) => t.id === echoTraineeId
    )!.workoutTemplate.meals[0].id;
    const replyDeltaRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', echoCookie, {
        action: 'coach-reply-saved-meal',
        traineeId: echoTraineeId,
        presetId: 'preset-echo-1',
        reply: 'תוסיף עגבניה וזה מעולה לבוקר!',
        promoteToSlotId: `workout::${targetMealSlotId}`,
      })
    );
    assert.equal(replyDeltaRes.status, 200);
    const replyDeltaJson = await replyDeltaRes.json();
    assert.equal(replyDeltaJson.ok, true);
    assert.equal(replyDeltaJson.preset?.id, 'preset-echo-1');
    assert.ok(replyDeltaJson.workoutTemplate?.meals?.[0]?.recommendedOptions?.some((o: string) => o.includes('טוסט חלבון')));
    assert.equal(replyDeltaJson.promotedDayType, 'workout');

    // Gap 5 & 10: save-template OCC (409) & per-coach duplicate name check
    const saveT1 = await dataRoute.POST(
      mkReq('/api/data', 'POST', echoCookie, {
        action: 'save-template',
        template: {
          id: 'tpl-echo-occ-1',
          name: 'תבנית התאמה ייחודית',
          description: 'v1',
          dayType: 'workout',
          tolerancePercent: 10,
          meals: [
            {
              id: 'meal-1',
              name: 'בוקר',
              targets: { calories: 400, protein: 30, carbs: 40, fat: 12 },
            },
          ],
        },
      })
    );
    assert.equal(saveT1.status, 200);
    const t1Json = await saveT1.json();
    const staleUpdatedAt = t1Json.template.updatedAt as string;
    const staleHash = computeNutritionTemplateConflictHash(t1Json.template);

    // Gap 10: Same coach creating ANOTHER ID with exact normalized name -> 409 TEMPLATE_DUPLICATE_NAME
    const sameCoachDupRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', echoCookie, {
        action: 'save-template',
        template: {
          id: 'tpl-echo-occ-dup',
          name: '  תבנית התאמה ייחודית  ',
          description: 'dup',
          dayType: 'workout',
          tolerancePercent: 10,
          meals: [
            {
              id: 'meal-1',
              name: 'בוקר',
              targets: { calories: 450, protein: 30, carbs: 45, fat: 12 },
            },
          ],
        },
      })
    );
    assert.equal(sameCoachDupRes.status, 409);
    const sameCoachDupJson = await sameCoachDupRes.json();
    assert.equal(sameCoachDupJson.code, 'TEMPLATE_DUPLICATE_NAME');

    // Consecutive internal spaces collapse before duplicate check -> also 409 TEMPLATE_DUPLICATE_NAME
    const multiSpaceDupRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', echoCookie, {
        action: 'save-template',
        template: {
          id: 'tpl-echo-occ-dup-spaces',
          name: '  תבנית    התאמה   ייחודית  ',
          description: 'dup spaces',
          dayType: 'workout',
          tolerancePercent: 10,
          meals: [
            {
              id: 'meal-1',
              name: 'בוקר',
              targets: { calories: 450, protein: 30, carbs: 45, fat: 12 },
            },
          ],
        },
      })
    );
    assert.equal(multiSpaceDupRes.status, 409);
    const multiSpaceDupJson = await multiSpaceDupRes.json();
    assert.equal(multiSpaceDupJson.code, 'TEMPLATE_DUPLICATE_NAME');

    // Gap 10: Different coach (Coach Bravo) IS allowed to save a template with that same name
    const diffCoachSameNameRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', coachBCookie, {
        action: 'save-template',
        template: {
          id: 'tpl-bravo-same-name-ok',
          name: 'תבנית התאמה ייחודית',
          description: 'bravo copy',
          dayType: 'workout',
          tolerancePercent: 10,
          meals: [
            {
              id: 'meal-1',
              name: 'בוקר',
              targets: { calories: 450, protein: 30, carbs: 45, fat: 12 },
            },
          ],
        },
      })
    );
    assert.equal(diffCoachSameNameRes.status, 200);

    // Valid update advances version
    const saveT2 = await dataRoute.POST(
      mkReq('/api/data', 'POST', echoCookie, {
        action: 'save-template',
        expectedUpdatedAt: staleUpdatedAt,
        expectedBaseHash: staleHash,
        template: {
          ...t1Json.template,
          description: 'v2',
          meals: [
            {
              id: 'meal-1',
              name: 'בוקר',
              targets: { calories: 520, protein: 40, carbs: 50, fat: 15 },
            },
          ],
        },
      })
    );
    assert.equal(saveT2.status, 200);

    // Stale expectedUpdatedAt / expectedBaseHash -> 409 TEMPLATE_CONFLICT + latestTemplate
    const conflictTplRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', echoCookie, {
        action: 'save-template',
        expectedUpdatedAt: staleUpdatedAt,
        expectedBaseHash: staleHash,
        template: {
          ...t1Json.template,
          description: 'stale-write',
        },
      })
    );
    assert.equal(conflictTplRes.status, 409);
    const conflictTplJson = await conflictTplRes.json();
    assert.equal(conflictTplJson.conflict, true);
    assert.equal(conflictTplJson.code, 'TEMPLATE_CONFLICT');
    assert.equal(conflictTplJson.latestTemplate?.description, 'v2');

    // Force overwrite succeeds cleanly
    const forceTplRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', echoCookie, {
        action: 'save-template',
        expectedUpdatedAt: staleUpdatedAt,
        forceOverwrite: true,
        template: {
          ...t1Json.template,
          description: 'v3-forced',
        },
      })
    );
    assert.equal(forceTplRes.status, 200);

    // Update trainee plan OCC: compute current hash, mutate, then stale write hits 409 + latestPlan
    const echoBeforePlan = (await getServerCoachRosterState(echoCoachId)).trainees.find(
      (t) => t.id === echoTraineeId
    )!;
    const stalePlanHash = computeTraineePlanConflictHash(
      echoBeforePlan.workoutTemplate,
      echoBeforePlan.tolerancePercent,
      echoBeforePlan.enableWorkoutRestSplit
    );
    const planUpd1 = await dataRoute.POST(
      mkReq('/api/data', 'POST', echoCookie, {
        action: 'update-trainee-plan',
        traineeId: echoTraineeId,
        dayType: 'workout',
        tolerancePercent: 12,
        expectedBaseHash: stalePlanHash,
        updatedTemplate: {
          ...echoBeforePlan.workoutTemplate,
          name: 'Plan V2',
        },
      })
    );
    assert.equal(planUpd1.status, 200);

    const planConflictRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', echoCookie, {
        action: 'update-trainee-plan',
        traineeId: echoTraineeId,
        dayType: 'workout',
        tolerancePercent: 15,
        expectedBaseHash: stalePlanHash,
        updatedTemplate: {
          ...echoBeforePlan.workoutTemplate,
          name: 'Stale Plan',
        },
      })
    );
    assert.equal(planConflictRes.status, 409);
    const planConflictJson = await planConflictRes.json();
    assert.equal(planConflictJson.conflict, true);
    assert.equal(planConflictJson.latestPlan?.template?.name, 'Plan V2');

    const planForceRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', echoCookie, {
        action: 'update-trainee-plan',
        traineeId: echoTraineeId,
        dayType: 'workout',
        tolerancePercent: 15,
        forceOverwrite: true,
        updatedTemplate: {
          ...echoBeforePlan.workoutTemplate,
          name: 'Forced Plan',
        },
      })
    );
    assert.equal(planForceRes.status, 200);

    // Deleting a template and saving again with stale expectedUpdatedAt returns TEMPLATE_DELETED_CONFLICT
    const delT1Res = await dataRoute.POST(
      mkReq('/api/data', 'POST', echoCookie, {
        action: 'delete-template',
        templateId: 'tpl-echo-occ-1',
      })
    );
    assert.equal(delT1Res.status, 200);
    const deletedConflictRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', echoCookie, {
        action: 'save-template',
        expectedUpdatedAt: staleUpdatedAt,
        template: {
          ...t1Json.template,
          description: 'after-delete',
        },
      })
    );
    assert.equal(deletedConflictRes.status, 409);
    assert.equal((await deletedConflictRes.json()).code, 'TEMPLATE_DELETED_CONFLICT');
  });

  it('Round 3 Gaps 2 & 6: syncLinkedTrainees skips customized & cross-coach trainees, delete-template unlinks, and initializeRestFromWorkout copies atomically', async () => {
    const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<
      string,
      Handler
    >;
    const dataRoute = (await import('../../app/api/data/route')) as unknown as Record<
      string,
      Handler
    >;
    const { getServerDbState, updateTraineeAtomic } = await import('../../lib/serverStore');

    // Coach Fox creates a personal library template
    const foxRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', adminCookie, {
        action: 'admin-create-coach',
        name: 'Coach Sync R3',
        email: 'sync-r3@tpl.test',
        password: 'Sync-Pass-1',
        phone: '0502323232',
        inviteCode: 'sync-r3-code',
      })
    );
    assert.equal(foxRes.status, 200);
    const syncCoachId = (await foxRes.json()).coach.id as string;
    const syncLogin = await sess.POST(
      mkReq('/api/auth/session', 'POST', undefined, {
        action: 'login',
        email: 'sync-r3@tpl.test',
        password: 'Sync-Pass-1',
      })
    );
    const syncCookie = cookieOf(syncLogin);

    const baseLibTpl = {
      id: 'tpl-sync-r3-lib',
      name: 'תוכנית ספרייה לסנכרון',
      description: 'v1',
      dayType: 'workout',
      tolerancePercent: 10,
      meals: [
        {
          id: 'meal-1',
          name: 'ארוחת בסיס',
          targets: { calories: 400, protein: 30, carbs: 40, fat: 12 },
        },
      ],
    };
    assert.equal(
      (
        await dataRoute.POST(
          mkReq('/api/data', 'POST', syncCookie, {
            action: 'save-template',
            template: baseLibTpl,
          })
        )
      ).status,
      200
    );

    const createTr = async (
      name: string,
      email: string,
      cookie: string,
      templateId = 'tpl-sync-r3-lib'
    ) => {
      const r = await dataRoute.POST(
        mkReq('/api/data', 'POST', cookie, {
          action: 'coach-create-trainee',
          name,
          email,
          phone: '0509990001',
          goal: 'חיטוב',
          templateId,
        })
      );
      assert.equal(r.status, 200);
      return (await r.json()).trainee.id as string;
    };

    const cleanTraineeId = await createTr('Clean Linked', 'clean-r3@tpl.test', syncCookie);
    const customTraineeId = await createTr('Custom Linked', 'custom-r3@tpl.test', syncCookie);
    const bravoTraineeId = await createTr(
      'Cross Coach Linked',
      'bravo-link-r3@tpl.test',
      coachBCookie,
      'tpl-cut-1850'
    );

    // Explicitly customize customTrainee and ensure bravoTrainee is linked to tpl-sync-r3-lib too
    await updateTraineeAtomic(customTraineeId, (t) => ({
      ...t,
      workoutTemplate: {
        ...t.workoutTemplate,
        customizedAfterAssign: true,
        meals: [{ id: 'meal-1', name: 'ארוחה מותאמת', targets: { calories: 888, protein: 60, carbs: 80, fat: 25 } }],
      },
    }));
    await updateTraineeAtomic(bravoTraineeId, (t) => ({
      ...t,
      workoutTemplate: {
        ...baseLibTpl,
        dayType: 'workout',
        sourceTemplateId: 'tpl-sync-r3-lib',
        customizedAfterAssign: false,
      },
    }));

    // Save template with syncLinkedTrainees: true
    const syncSaveRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', syncCookie, {
        action: 'save-template',
        syncLinkedTrainees: true,
        template: {
          ...baseLibTpl,
          meals: [
            {
              id: 'meal-1',
              name: 'ארוחה מעודכנת מסנכרון',
              targets: { calories: 610, protein: 45, carbs: 60, fat: 18 },
            },
          ],
        },
      })
    );
    assert.equal(syncSaveRes.status, 200);
    const syncJson = await syncSaveRes.json();
    assert.deepEqual(syncJson.syncedTraineeIds, [cleanTraineeId]);
    assert.equal(syncJson.syncedPlansDelta?.length, 1);

    const stAfterSync = await getServerDbState();
    const cleanAfter = stAfterSync.trainees.find((t) => t.id === cleanTraineeId)!;
    const customAfter = stAfterSync.trainees.find((t) => t.id === customTraineeId)!;
    const bravoAfter = stAfterSync.trainees.find((t) => t.id === bravoTraineeId)!;
    assert.equal(cleanAfter.workoutTemplate.meals[0].targets.calories, 610);
    assert.equal(cleanAfter.workoutTemplate.sourceTemplateId, 'tpl-sync-r3-lib');
    assert.equal(customAfter.workoutTemplate.meals[0].targets.calories, 888);
    assert.equal(bravoAfter.workoutTemplate.meals[0].targets.calories, 400);

    // Gap 6: initializeRestFromWorkout atomically clones workoutTemplate to restTemplate
    const splitInitRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', syncCookie, {
        action: 'coach-update-ai-notes-and-split',
        traineeId: cleanTraineeId,
        enableWorkoutRestSplit: true,
        initializeRestFromWorkout: true,
      })
    );
    assert.equal(splitInitRes.status, 200);
    const splitInitJson = await splitInitRes.json();
    assert.equal(splitInitJson.enableWorkoutRestSplit, true);
    assert.equal(splitInitJson.restTemplate?.dayType, 'rest');
    assert.equal(splitInitJson.restTemplate?.meals?.[0]?.targets?.calories, 610);
    assert.equal(splitInitJson.restTemplate?.sourceTemplateId, undefined);
    assert.equal(splitInitJson.restTemplate?.customizedAfterAssign, true);

    // Delete template unlinks sync coach's trainees without deleting their plans
    const delSyncTplRes = await dataRoute.POST(
      mkReq('/api/data', 'POST', syncCookie, {
        action: 'delete-template',
        templateId: 'tpl-sync-r3-lib',
      })
    );
    assert.equal(delSyncTplRes.status, 200);
    const delJson = await delSyncTplRes.json();
    assert.ok(Array.isArray(delJson.unlinkedTraineeIds));
    assert.ok(delJson.unlinkedTraineeIds.includes(cleanTraineeId));
    assert.ok(!delJson.unlinkedTraineeIds.includes(bravoTraineeId));
    const stAfterDel = await getServerDbState();
    const cleanUnlinked = stAfterDel.trainees.find((t) => t.id === cleanTraineeId)!;
    assert.equal(cleanUnlinked.workoutTemplate.sourceTemplateId, undefined);
    assert.equal(cleanUnlinked.workoutTemplate.meals[0].targets.calories, 610);
    assert.ok(syncCoachId);
  });

  it('Round 3 Gaps 3 & 9: split-aware coach alerts and both:: promotable meal slots', async () => {
    const {
      detectTraineeActivityEvents,
      formatMealSlotNameForCoachAlert,
    } = await import('../../lib/coachAlertDetector');
    const {
      applyPromotedOptionToTraineeTemplates,
      getCombinedTraineeMealSlots,
    } = await import('../../lib/mealSlots');

    const baseTrainee = {
      id: 'tr-alert-1',
      email: 'alert@tpl.test',
      status: 'active' as const,
      name: 'מאיה',
      avatar: 'מ',
      phone: '050',
      goal: 'חיטוב',
      currentWeight: 62,
      targetWeight: 58,
      tolerancePercent: 10,
      primaryCoachId: coachBId,
      sharedCoachIds: [],
      enableWorkoutRestSplit: true,
      favoriteFoodIds: [],
      weightHistory: [],
      workoutTemplate: {
        id: 'w-a',
        name: 'W',
        description: '',
        dayType: 'workout' as const,
        tolerancePercent: 10,
        meals: [
          {
            id: 'slot-1',
            name: 'בוקר אימון אחרי סקוואט',
            targets: { calories: 500, protein: 35, carbs: 50, fat: 15 },
          },
          {
            id: 'slot-w-only',
            name: 'שייק אימון בלבד',
            targets: { calories: 250, protein: 25, carbs: 20, fat: 3 },
          },
        ],
      },
      restTemplate: {
        id: 'r-a',
        name: 'R',
        description: '',
        dayType: 'rest' as const,
        tolerancePercent: 10,
        meals: [
          {
            id: 'slot-1',
            name: 'בוקר מנוחה קל',
            targets: { calories: 350, protein: 30, carbs: 25, fat: 14 },
          },
        ],
      },
      logs: {
        '2026-12-05': {
          date: '2026-12-05',
          dayType: 'rest' as const,
          waterCups: 2,
          waterGoal: 8,
          meals: {},
        },
        '2026-12-06': {
          date: '2026-12-06',
          dayType: 'workout' as const,
          waterCups: 2,
          waterGoal: 8,
          meals: {},
        },
      },
    };

    // Gap 3: formatMealSlotNameForCoachAlert & detectTraineeActivityEvents pick day-appropriate slot labels + tag
    assert.equal(
      formatMealSlotNameForCoachAlert(baseTrainee, 'slot-1', '2026-12-05'),
      'בוקר מנוחה קל (יום מנוחה)'
    );
    assert.equal(
      formatMealSlotNameForCoachAlert(baseTrainee, 'slot-1', '2026-12-06'),
      'בוקר אימון אחרי סקוואט (יום אימון)'
    );
    assert.equal(
      formatMealSlotNameForCoachAlert(
        { ...baseTrainee, enableWorkoutRestSplit: false },
        'slot-1',
        '2026-12-05'
      ),
      'בוקר אימון אחרי סקוואט'
    );

    const nextWithRestMeal = {
      ...baseTrainee,
      logs: {
        ...baseTrainee.logs,
        '2026-12-05': {
          ...baseTrainee.logs['2026-12-05'],
          meals: {
            'slot-1': {
              mealSlotId: 'slot-1',
              updatedAt: '2026-12-05T09:00:00.000Z',
              items: [
                {
                  id: 'f1',
                  name: 'יוגורט PRO',
                  unitLabel: 'גביע',
                  quantity: 1,
                  grams: 200,
                  macros: { calories: 140, protein: 20, carbs: 10, fat: 1 },
                  source: 'ai-text' as const,
                },
              ],
            },
          },
        },
      },
    };
    const detected = detectTraineeActivityEvents(baseTrainee, nextWithRestMeal);
    assert.equal(detected.length, 1);
    assert.ok(detected[0].text.startsWith('בוקר מנוחה קל (יום מנוחה):'));

    // Gap 9: includeBoth emits both::slotId for shared slot IDs without changing default call
    const legacySlots = getCombinedTraineeMealSlots(baseTrainee);
    assert.ok(!legacySlots.some((s) => s.optionKey.startsWith('both::')));
    assert.equal(legacySlots.length, 3);

    const promotableSlots = getCombinedTraineeMealSlots(baseTrainee, {
      includeBoth: true,
    });
    const bothEntry = promotableSlots.find((s) => s.optionKey === 'both::slot-1');
    assert.ok(bothEntry);
    assert.ok(!promotableSlots.some((s) => s.optionKey === 'both::slot-w-only'));

    const promotedBoth = applyPromotedOptionToTraineeTemplates(
      baseTrainee,
      bothEntry.optionKey,
      'טוסט חלבון מומלץ'
    );
    assert.equal(promotedBoth.targetDayType, 'both');
    assert.ok(promotedBoth.workoutTemplate.meals[0].recommendedOptions?.includes('טוסט חלבון מומלץ'));
    assert.ok(promotedBoth.restTemplate.meals[0].recommendedOptions?.includes('טוסט חלבון מומלץ'));
  });

  it('Round 3 Gap 8: smart fallback uses safe coach recommendedOptions & coachOptionCache normalizes, bounds to 50, and expires TTL', async () => {
    const { buildSmartConstrainedSuggestions } = await import(
      '../../lib/mealRecommendFallback'
    );
    const {
      buildCoachOptionCacheKey,
      cloneCachedItemsWithFreshIds,
      getCachedCoachOptionAnalysis,
      saveCachedCoachOptionAnalysis,
    } = await import('../../lib/coachOptionCache');

    const dairyAllergicTrainee = {
      id: 'tr-fb-1',
      email: 'fb@tpl.test',
      status: 'active' as const,
      name: 'דני',
      avatar: 'ד',
      phone: '050',
      goal: 'חיטוב',
      currentWeight: 80,
      targetWeight: 75,
      tolerancePercent: 10,
      primaryCoachId: coachBId,
      sharedCoachIds: [],
      favoriteFoodIds: [],
      weightHistory: [],
      workoutTemplate: {
        id: 'w',
        name: 'W',
        description: '',
        dayType: 'workout' as const,
        tolerancePercent: 10,
        meals: [],
      },
      restTemplate: {
        id: 'r',
        name: 'R',
        description: '',
        dayType: 'rest' as const,
        tolerancePercent: 10,
        meals: [],
      },
      onboarding: {
        completed: true,
        measurementsCompleted: true,
        dietaryPreferences: [],
        favoriteMustHaveFoods: [],
        dislikedOrAllergies: ['רגיש ללקטוז / ללא חלב'],
        eatingChallenges: [],
      },
      logs: {},
    };

    const suggestions = buildSmartConstrainedSuggestions(
      { calories: 420, protein: 32, carbs: 35, fat: 15 },
      dairyAllergicTrainee,
      {
        slotRecommendedOptions: [
          'גביע קוטג׳ + יוגורט חלבון', // unsafe -> must be skipped
          '2 ביצים עם לחם מלא ואבוקדו', // safe -> must be prioritized!
        ],
        resolvedDayType: 'rest',
        tolerancePct: 10,
        resolvedMealName: 'ארוחת בוקר',
      }
    );
    assert.equal(suggestions.length, 3);
    assert.ok(suggestions[0].whyItFits.includes('אופציה מומלצת מהמאמן'));
    assert.ok(!suggestions[0].title.includes('קוטג'));

    // coachOptionCache with mocked window.localStorage
    const storeMap = new Map<string, string>();
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window: unknown }).window = {
      localStorage: {
        getItem: (k: string) => storeMap.get(k) ?? null,
        setItem: (k: string, v: string) => {
          storeMap.set(k, v);
        },
      },
    };
    try {
      const k1 = buildCoachOptionCacheKey(
        'tr-1',
        '  חביתה   עם   גבינה ',
        ['בבית', 'מהיר'],
        { mealSlotId: 'meal-1', dayType: 'workout', targetCalories: 450 }
      );
      const k2 = buildCoachOptionCacheKey(
        'tr-1',
        'חביתה עם גבינה',
        ['מהיר', 'בבית'],
        { mealSlotId: 'meal-1', dayType: 'workout', targetCalories: 450 }
      );
      assert.equal(k1, k2);
      const kDiffSlot = buildCoachOptionCacheKey(
        'tr-1',
        'חביתה עם גבינה',
        ['מהיר', 'בבית'],
        { mealSlotId: 'meal-2', dayType: 'workout', targetCalories: 650 }
      );
      const kDiffDay = buildCoachOptionCacheKey(
        'tr-1',
        'חביתה עם גבינה',
        ['מהיר', 'בבית'],
        { mealSlotId: 'meal-1', dayType: 'rest', targetCalories: 450 }
      );
      assert.notEqual(k1, kDiffSlot);
      assert.notEqual(k1, kDiffDay);

      const t0 = 1_700_000_000_000;
      const sampleItem = {
        id: 'orig-1',
        name: 'חביתה',
        unitLabel: '2 יחידות',
        quantity: 1,
        grams: 120,
        macros: { calories: 172, protein: 15, carbs: 1, fat: 11 },
        source: 'ai-text' as const,
      };
      saveCachedCoachOptionAnalysis(k1, { items: [sampleItem], engine: 'gemini-test' }, t0);
      const hit = getCachedCoachOptionAnalysis(k2, t0 + 1000);
      assert.ok(hit && hit.items.length === 1);

      const cloned = cloneCachedItemsWithFreshIds(hit.items, t0 + 2000);
      const clonedSameMs = cloneCachedItemsWithFreshIds(hit.items, t0 + 2000);
      assert.notEqual(cloned[0].id, 'orig-1');
      assert.notEqual(cloned[0].id, clonedSameMs[0].id);

      // Expired past 14-day TTL returns null
      const expired = getCachedCoachOptionAnalysis(
        k2,
        t0 + 15 * 24 * 60 * 60 * 1000
      );
      assert.equal(expired, null);

      // Bounding: saving 55 entries retains at most 50 (keeps latest 50)
      for (let i = 0; i < 55; i++) {
        saveCachedCoachOptionAnalysis(
          `tr-1::opt-${i}::`,
          { items: [sampleItem] },
          t0 + 10_000 + i * 100
        );
      }
      assert.equal(
        getCachedCoachOptionAnalysis('tr-1::opt-0::', t0 + 20_000),
        null
      );
      assert.ok(
        getCachedCoachOptionAnalysis('tr-1::opt-54::', t0 + 20_000) !== null
      );
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
    }
  });
});
