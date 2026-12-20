/**
 * What a trainee can store about themselves through the full save (`trainee-self-update`): onboarding profile,
 * favorites, saved meals, weigh-ins, measurements and weekly check-ins; plus the personal-food image link.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { sanitizeTraineeOnboarding } from '../traineeOnboardingSanitize';
import { guardMeasurementsHistory, guardWeeklyCheckIns, guardWeightHistory } from '../traineeWritePolicy';
import { MAX_RECIPE_COMPONENT_GRAMS } from '../itemLimits';
import { isOwnMediaViewUrl } from '../traineeMealGuard';
import { extractMediaPathFromUrl } from '../mediaServer';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-profile-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'profile-secret';
env.COACH_EMAIL = 'admin@profile.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'profile-invite';

const TODAY = '2026-12-08';
const ctx = (extra: Record<string, unknown> = {}) => ({ logs: {}, activeDateRange: { limitPast: true, pastDays: 3, futureDays: 0 }, ...extra }) as never;

describe('onboarding sanitizer (pure)', () => {
  const full = {
    completed: true, measurementsCompleted: true, goal: 'חיטוב', age: 31, birthDate: '1995-04-02', gender: 'female', heightCm: 168,
    activityLevel: 'תנועתי חלקית', activityLevelNote: 'הערה', strengthWorkoutsPerWeek: '3', strengthWorkoutsNote: '', walkingSessionsPerWeek: '2',
    walkingSessionsNote: '', sleepHours: '7', sleepHoursNote: '', dietaryPreferences: ['צמחוני'], dietaryPreferencesNote: 'x',
    favoriteMustHaveFoods: ['אורז'], favoriteMustHaveFoodsNote: '', dislikedOrAllergies: ['בוטנים'], dislikedOrAllergiesNote: '',
    eatingChallenges: ['לילה'], scheduleAndNotes: 'עובדת משמרות', estimatedBmr: 1450, estimatedTdee: 2100, completedAt: '2026-12-01T10:00:00.000Z',
  };
  it('a real onboarding survives unchanged', () => {
    const out = sanitizeTraineeOnboarding(full, undefined)! as unknown as Record<string, unknown>;
    for (const [k, v] of Object.entries(full)) assert.deepEqual(out[k], v, k);
  });
  it('bounds sizes, drops unknown keys, rejects junk numbers and keeps the stored value instead', () => {
    const stored = { ...full } as never;
    const out = sanitizeTraineeOnboarding(
      { ...full, goal: 'ש'.repeat(5000), scheduleAndNotes: 'n'.repeat(9999), dietaryPreferences: Array.from({ length: 500 }, (_, i) => 'x'.repeat(500) + i), heightCm: 9999, estimatedBmr: -5, age: 'abc', gender: 'other', birthDate: 'not-a-date', evil: { a: 1 }, __proto__x: 1 },
      stored
    ) as unknown as Record<string, unknown>;
    assert.equal((out.goal as string).length, 120);
    assert.equal((out.scheduleAndNotes as string).length, 400);
    assert.equal((out.dietaryPreferences as string[]).length, 20);
    assert.ok((out.dietaryPreferences as string[]).every((s) => s.length <= 80));
    assert.equal(out.heightCm, 168);
    assert.equal(out.estimatedBmr, 1450);
    assert.equal(out.age, 31);
    assert.equal(out.gender, 'female');
    assert.equal(out.birthDate, '1995-04-02');
    assert.equal('evil' in out, false);
  });
  it('no onboarding sent -> the stored one stays', () => {
    const stored = { ...full } as never;
    assert.equal(sanitizeTraineeOnboarding(undefined, stored), stored);
    assert.equal(sanitizeTraineeOnboarding('x', stored), stored);
  });
});

describe('history guards (pure)', () => {
  const weekdaysOnly = (days: number[]) => ({ weight: { mode: 'weekdays', weekdays: days } });
  // 2026-12-08 is a Tuesday (2); 2026-12-07 a Monday (1)
  it('weigh-ins: new entries need an open weigh-in day and the date window; unchanged old ones stay; markers pass; junk dates do not', () => {
    const existing = ctx({ metricsSchedule: weekdaysOnly([2]) });
    const prev = [{ date: 'התחלה', weight: 80 }, { date: '2026-10-01', weight: 79 }];
    const next = [
      ...prev,
      { date: '2026-12-08', weight: 78 }, // Tuesday, open, today
      { date: '2026-12-07', weight: 78 }, // Monday: closed
      { date: '2026-12-01', weight: 78 }, // Tuesday but outside the window
      { date: 'junk text', weight: 78 },
      { date: '2026-12-09', weight: 78 }, // future
      { date: 'היום', weight: 77 },
    ];
    const out = guardWeightHistory(existing, prev, next, TODAY);
    assert.deepEqual(out.map((e) => e.date), ['התחלה', '2026-10-01', '2026-12-08', 'היום']);
  });
  it('a changed old entry goes back to the stored value when its day is closed', () => {
    const existing = ctx({ metricsSchedule: weekdaysOnly([2]) });
    const prev = [{ date: '2026-12-07', weight: 80 }];
    const out = guardWeightHistory(existing, prev, [{ date: '2026-12-07', weight: 60 }], TODAY);
    assert.deepEqual(out, prev);
  });
  it('measurements and check-ins: refused only when the coach switched them off (the app dates them today), or dated outside the window', () => {
    const open = ctx({ metricsSchedule: { measurements: { mode: 'interval', everyDays: 1 }, weeklyCheckIn: { mode: 'interval', everyDays: 7 } } });
    const hidden = ctx({ metricsSchedule: { measurements: { mode: 'hidden' } } });
    const m = [{ date: TODAY, waistNavelCm: 80 }];
    assert.equal(guardMeasurementsHistory(open, [], m, TODAY).length, 1);
    assert.equal(guardMeasurementsHistory(hidden, [], m, TODAY).length, 0);
    assert.equal(guardMeasurementsHistory(open, [], [{ date: '2020-01-01', waistNavelCm: 80 }, { date: 'היום', waistNavelCm: 80 }], TODAY).length, 0);
    const c = [{ id: 'chk-1', date: TODAY, weightKg: 70, energyLevel: 3, hungerLevel: 3, sleepQuality: 3 }];
    assert.equal(guardWeeklyCheckIns(open, [], c, TODAY).length, 1);
    assert.equal(guardWeeklyCheckIns(ctx(), [], c, TODAY).length, 0, 'hidden by default');
    assert.equal(guardWeeklyCheckIns(ctx(), c, c, TODAY).length, 1, 'an entry that is already stored stays');
  });
  it('a personal food image link must be on our media proxy, not just end in its path', () => {
    assert.equal(isOwnMediaViewUrl('/api/media/view?path=trainees%2Fuser-abc%2Fcustom_food%2Fimg-1234.jpg', extractMediaPathFromUrl), true);
    assert.equal(isOwnMediaViewUrl('https://fitness.spot-base.com/api/media/view?path=trainees%2Fuser-abc%2Fcustom_food%2Fimg-1234.jpg', extractMediaPathFromUrl), true);
    assert.equal(isOwnMediaViewUrl('https://evil.example/api/media/view?path=trainees%2Fuser-abc%2Fcustom_food%2Fimg-1234.jpg', extractMediaPathFromUrl), false);
    assert.equal(isOwnMediaViewUrl('http://fitness.spot-base.com/api/media/view?path=trainees%2Fuser-abc%2Fcustom_food%2Fimg-1234.jpg', extractMediaPathFromUrl), false);
    assert.equal(isOwnMediaViewUrl('/api/media/view?path=../x', extractMediaPathFromUrl), false);
  });
});

type H = (r: NextRequest) => Promise<Response>;
let data: Record<string, H>;
let store: typeof import('../serverStore');
let n = 0;
let cookie = '';
let id = '';
const mk = (m: string, c: string, body?: unknown, url = '/api/data') => {
  const h: Record<string, string> = { 'x-real-ip': `198.51.100.${(n++ % 250) + 1}`, origin: 'http://localhost', host: 'localhost' };
  if (c) h.cookie = c;
  if (body !== undefined) h['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, { method: m, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
};
const ck = (r: Response) => r.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const stored = async (): Promise<any> => (await store.getSingleTraineeFromServer(id))!;
const save = async (patch: Record<string, unknown>) => {
  const t = await stored();
  return data.POST(mk('POST', cookie, { action: 'trainee-self-update', trainee: { id, name: t.name, currentWeight: t.currentWeight, ...patch } }));
};
const item = (o: Record<string, unknown> = {}) => ({ id: 'i' + Math.random().toString(36).slice(2, 8), name: 'אורז', grams: 100, macros: { calories: 100, protein: 1, carbs: 1, fat: 1 }, ...o });

describe('trainee-self-update stores bounded profile data', () => {
  before(async () => {
    const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, H>;
    data = (await import('../../app/api/data/route')) as unknown as Record<string, H>;
    store = await import('../serverStore');
    const r = await sess.POST(mk('POST', '', { action: 'register', name: 'Pf', email: 'pf@profile.test', password: 'Profile-Pass-123', inviteCode: 'profile-invite' }, '/api/auth/session'));
    id = (await r.json()).user.id;
    cookie = ck(r);
  });
  after(() => {
    process.chdir(originalCwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('onboarding and favorites are bounded', async () => {
    const res = await save({
      onboarding: { completed: true, measurementsCompleted: false, goal: 'ש'.repeat(5000), scheduleAndNotes: 'n'.repeat(9999), dietaryPreferences: ['a', 'b'], favoriteMustHaveFoods: [], dislikedOrAllergies: [], eatingChallenges: [], evil: 'x'.repeat(100000) },
      favoriteFoodIds: ['f1', 'f1', 123, null, 'y'.repeat(500), 'foodiepedia-p-' + 'a'.repeat(80), ...Array.from({ length: 200 }, (_, i) => `g${i}`)],
    });
    assert.equal(res.status, 200);
    const t = await stored();
    assert.equal(t.onboarding.goal.length, 120);
    assert.equal(t.onboarding.scheduleAndNotes.length, 400);
    assert.equal('evil' in t.onboarding, false);
    assert.equal(t.favoriteFoodIds.length, 50);
    assert.equal(t.favoriteFoodIds.filter((x: string) => x === 'f1').length, 1);
    assert.ok(t.favoriteFoodIds.every((x: unknown) => typeof x === 'string' && (x as string).length <= 120));
    assert.ok(t.favoriteFoodIds.includes('foodiepedia-p-' + 'a'.repeat(80)), 'a long catalog id (94 chars) is kept whole');
  });

  it('saved meals: a changed preset is bounded, an unchanged one is not re-stamped, the coach question stays the stored one', async () => {
    const good = { id: 'p1', title: 'ארוחה שלי', items: [item()], mealSlotId: 'lunch' };
    assert.equal((await save({ savedMeals: [good] })).status, 200);
    const first = (await stored()).savedMeals[0];
    assert.equal(first.title, 'ארוחה שלי');
    // unchanged -> same object, same updatedAt
    assert.equal((await save({ savedMeals: [first] })).status, 200);
    assert.equal((await stored()).savedMeals[0].updatedAt, first.updatedAt);
    // changed with garbage
    const res = await save({
      savedMeals: [{ ...first, title: 'ת'.repeat(5000), items: Array.from({ length: 500 }, () => item({ name: 'ש'.repeat(5000), grams: 1e9 })), coachQuestion: { text: 'forged' }, photoDataUrls: Array.from({ length: 30 }, (_, i) => 'data:image/jpeg;base64,' + 'A'.repeat(500) + i) }, 'not an object', { title: 'no id', items: [item()] }],
    });
    assert.equal(res.status, 200);
    const after = (await stored()).savedMeals;
    assert.equal(after.length, 1, 'junk entries dropped');
    assert.ok(after[0].title.length <= 90);
    assert.ok(after[0].items.length <= 35);
    assert.ok(after[0].items.every((i: { grams: number; name: string }) => i.grams <= MAX_RECIPE_COMPONENT_GRAMS && i.name.length <= 200));
    assert.equal(after[0].coachQuestion, undefined);
    assert.ok((after[0].photoDataUrls || []).length <= 3);
  });

  it('weigh-ins, measurements and check-ins follow the coach settings', async () => {
    // weigh-in only on weekdays that are not today
    const dow = new Date(`${today}T12:00:00Z`).getUTCDay();
    await store.updateTraineeAtomic(id, (t) => ({
      ...t,
      activeDateRange: { pastDays: 5, futureDays: 0 },
      metricsSchedule: { weight: { mode: 'weekdays', weekdays: [(dow + 1) % 7] }, measurements: { mode: 'hidden' }, weeklyCheckIn: { mode: 'hidden' } } as never,
    }));
    const base = (await stored()).weightHistory;
    const res = await save({
      weightHistory: [...base, { date: today, weight: 70 }, { date: 'junk', weight: 70 }],
      measurementsHistory: [{ date: today, waistNavelCm: 80 }],
      weeklyCheckIns: [{ id: 'chk-1', date: today, weightKg: 70, energyLevel: 3, hungerLevel: 3, sleepQuality: 3 }],
    });
    assert.equal(res.status, 200);
    let t = await stored();
    assert.equal(t.weightHistory.some((w: { date: string }) => w.date === today || w.date === 'junk'), false);
    assert.equal((t.measurementsHistory || []).length, 0);
    assert.equal((t.weeklyCheckIns || []).length, 0);
    // coach opens everything for today
    await store.updateTraineeAtomic(id, (x) => ({ ...x, metricsSchedule: { weight: { mode: 'interval', everyDays: 1 }, measurements: { mode: 'interval', everyDays: 1 }, weeklyCheckIn: { mode: 'interval', everyDays: 1 } } as never }));
    t = await stored();
    const ok = await save({
      weightHistory: [...t.weightHistory, { date: today, weight: 70 }],
      measurementsHistory: [{ date: today, waistNavelCm: 80 }],
      weeklyCheckIns: [{ id: 'chk-1', date: today, weightKg: 70, energyLevel: 3, hungerLevel: 3, sleepQuality: 3 }],
    });
    assert.equal(ok.status, 200);
    t = await stored();
    assert.equal(t.weightHistory.some((w: { date: string }) => w.date === today), true);
    assert.equal(t.measurementsHistory.length, 1);
    assert.equal(t.weeklyCheckIns.length, 1);
  });
});
