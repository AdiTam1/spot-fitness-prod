/**
 * Value limits and coach-owned fields for trainee writes through /api/data (what the UI never sends but the API accepts):
 * name length, mealTime, photos, meals per day, coach feedback / coach marks, observation flag, water goal.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';
import { guardItemCoachMarks, guardMealTime, isAllowedTraineePhotoUrl, MAX_MEALS_PER_DAY, MAX_MEAL_PHOTOS } from '../traineeMealGuard';
import { MAX_ITEM_GRAMS, MAX_ITEM_KCAL, MAX_ITEM_MACRO_GRAMS, MAX_ITEM_QUANTITY } from '../itemLimits';
import { revertDisallowedTraineeLogChanges } from '../traineeWritePolicy';
import { resolveMealPhotos } from '../mealHistory';
import { clampLoggedItems, MAX_ITEM_NAME_CHARS } from '../loggedItemClamp';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-limits-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'limits-secret';
env.COACH_EMAIL = 'admin@limits.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'limits-invite';

describe('guards (pure)', () => {
  it('photo urls: small inline images, our media links and https links to OUR hosts pass; everything else does not', () => {
    assert.equal(isAllowedTraineePhotoUrl('data:image/jpeg;base64,AAAA'), true);
    assert.equal(isAllowedTraineePhotoUrl('/api/media/view?path=trainees%2Fx%2Fa.jpg'), true);
    assert.equal(isAllowedTraineePhotoUrl('https://fitness-media.spot-base.com/x.png'), true);
    assert.equal(isAllowedTraineePhotoUrl('https://fitness.spot-base.com/api/media/view?path=a%2Fb.jpg'), true);
    assert.equal(isAllowedTraineePhotoUrl('https://abcd.supabase.co/storage/v1/object/sign/x.jpg'), true);
    assert.equal(isAllowedTraineePhotoUrl('https://acc.r2.cloudflarestorage.com/b/x.jpg'), true);
    for (const bad of ['javascript:alert(1)', 'http://fitness.spot-base.com/x.png', 'https://evil.example/x.png', 'https://fitness.spot-base.com.evil.example/x.png', 'https://evilsupabase.co/x.png', 'https://x.example/api/media/view?path=a', 'data:text/html;base64,AAAA', 'data:image/svg+xml;base64,AAAA', '', 5, null]) {
      assert.equal(isAllowedTraineePhotoUrl(bad), false, String(bad));
    }
    assert.equal(isAllowedTraineePhotoUrl('data:image/jpeg;base64,' + 'A'.repeat(1_600_000)), false);
  });
  it('a photo already stored on the meal is never dropped (old meals keep their photos), but a script scheme still is', () => {
    const stored = new Set(['https://old-host.example/legacy.jpg', 'data:image/jpeg;base64,' + 'A'.repeat(1_700_000), 'javascript:alert(1)']);
    assert.equal(isAllowedTraineePhotoUrl('https://old-host.example/legacy.jpg', stored), true);
    assert.equal(isAllowedTraineePhotoUrl([...stored][1], stored), true);
    assert.equal(isAllowedTraineePhotoUrl('javascript:alert(1)', stored), false);
    assert.equal(isAllowedTraineePhotoUrl('https://old-host.example/legacy.jpg'), false, 'not stored -> not allowed');
  });
  it('one set of item limits', () => {
    assert.deepEqual([MAX_ITEM_GRAMS, MAX_ITEM_KCAL, MAX_ITEM_MACRO_GRAMS, MAX_ITEM_QUANTITY], [5000, 10000, 5000, 1000]);
    const big = [{ id: 'a', name: 'x', grams: 60000, quantity: 5000, macros: { calories: 90000, protein: 9000, carbs: 7000, fat: 6000 } }] as never;
    const c = clampLoggedItems(big)[0] as any;
    assert.deepEqual([c.grams, c.quantity, c.macros.calories, c.macros.protein, c.macros.carbs, c.macros.fat], [5000, 1000, 10000, 5000, 5000, 5000]);
    const edge = [{ id: 'a', name: 'x', grams: 5000, quantity: 1000, macros: { calories: 10000, protein: 5000, carbs: 5000, fat: 5000 } }] as never;
    assert.equal(clampLoggedItems(edge), edge, 'values at the limit are untouched');
  });
  it('full save: new meal slots beyond the cap are dropped, stored ones stay', () => {
    const mk = (n: number, prefix: string) => Object.fromEntries(Array.from({ length: n }, (_, i) => [`${prefix}${i}`, { mealSlotId: `${prefix}${i}`, items: [] }]));
    const existing = { logs: { '2026-12-08': { date: '2026-12-08', waterGoal: 12, meals: mk(38, 's') } }, activeDateRange: { pastDays: 5, futureDays: 0 } } as never;
    const incoming = { '2026-12-08': { date: '2026-12-08', waterGoal: 12, meals: { ...mk(38, 's'), ...mk(30, 'new') } } } as never;
    const out = revertDisallowedTraineeLogChanges(existing, incoming, '2026-12-08') as any;
    const keys = Object.keys(out['2026-12-08'].meals);
    assert.equal(keys.length, MAX_MEALS_PER_DAY);
    assert.equal(keys.filter((k) => k.startsWith('s')).length, 38, 'all stored meals kept');
  });
  it('mealTime: HH:MM normalised, junk falls back to the stored value', () => {
    assert.equal(guardMealTime('7:05', undefined), '07:05');
    assert.equal(guardMealTime('13:00', '12:00'), '13:00');
    assert.equal(guardMealTime('99:99<script>', '12:00'), '12:00');
    assert.equal(guardMealTime('99:99', undefined), undefined);
    assert.equal(guardMealTime('', '12:00'), '');
  });
  it('item coach marks: kept only when stored with the same value, clearing is allowed', () => {
    const stored = [{ id: 'a', name: 'a', coachBadge: 'edited', coachEditedBy: 'דנה' }] as never;
    const next = [
      { id: 'a', name: 'a', coachBadge: 'edited', coachEditedBy: 'דנה' },
      { id: 'b', name: 'b', coachBadge: 'new', coachEditedBy: 'המאמן' },
      { id: 'c', name: 'c' },
    ] as never;
    const out = guardItemCoachMarks(next, stored) as any[];
    assert.equal(out[0].coachBadge, 'edited', 'stored mark kept');
    assert.equal(out[1].coachBadge, undefined, 'forged mark on a new item removed');
    assert.equal(out[1].coachEditedBy, undefined);
    const cleared = guardItemCoachMarks([{ id: 'a', name: 'a' }] as never, stored) as any[];
    assert.equal(cleared[0].coachBadge, undefined, 'clearing (seen) is allowed');
    const plain = [{ id: 'c', name: 'c' }] as never;
    assert.equal(guardItemCoachMarks(plain, stored), plain, 'nothing to fix -> same array');
  });
  it('item names are cut at the limit, normal items stay the same objects', () => {
    const long = [{ id: 'a', name: 'ש'.repeat(5000), grams: 1, macros: { calories: 1, protein: 0, carbs: 0, fat: 0 } }] as never;
    assert.equal((clampLoggedItems(long)[0] as any).name.length, MAX_ITEM_NAME_CHARS);
    const ok = [{ id: 'a', name: 'אורז', grams: 1, macros: { calories: 1, protein: 0, carbs: 0, fat: 0 } }] as never;
    assert.equal(clampLoggedItems(ok), ok);
  });
  it('full save: the trainee copy never changes isObservationDay or the water goal', () => {
    const existing = { logs: { '2026-12-08': { date: '2026-12-08', waterGoal: 12, meals: {} } }, activeDateRange: { pastDays: 5, futureDays: 0 } } as never;
    const incoming = {
      '2026-12-08': { date: '2026-12-08', waterGoal: 30, isObservationDay: true, waterCups: 3, meals: {} },
      '2026-12-07': { date: '2026-12-07', waterGoal: 99, isObservationDay: true, meals: {} },
    } as never;
    const out = revertDisallowedTraineeLogChanges(existing, incoming, '2026-12-08') as any;
    assert.equal(out['2026-12-08'].waterGoal, 12);
    assert.equal(out['2026-12-08'].isObservationDay, undefined);
    assert.equal(out['2026-12-08'].waterCups, 3, 'allowed fields still pass');
    assert.equal(out['2026-12-07'].waterGoal, 12, 'a new day starts with the standard goal');
    assert.equal(out['2026-12-07'].isObservationDay, undefined);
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
const post = (b: unknown) => data.POST(mk('POST', cookie, b));
const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
const item = (o: Record<string, unknown> = {}) => ({ id: 'i' + Math.random().toString(36).slice(2, 8), name: 'אורז', grams: 100, macros: { calories: 100, protein: 1, carbs: 1, fat: 1 }, ...o });
const meals = async () => ((await store.getSingleTraineeFromServer(id))!.logs[today]?.meals ?? {}) as Record<string, any>;
const upsert = async (slot: string, m: Record<string, unknown>) => {
  const res = await post({ action: 'upsert-meal-slot', date: today, mealSlotId: slot, meal: { mealSlotId: slot, items: [item()], ...m } });
  return { status: res.status, saved: (await meals())[slot] };
};

describe('/api/data trainee input limits', () => {
  before(async () => {
    const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, H>;
    data = (await import('../../app/api/data/route')) as unknown as Record<string, H>;
    store = await import('../serverStore');
    const r = await sess.POST(mk('POST', '', { action: 'register', name: 'L', email: 'l@limits.test', password: 'Limits-Pass-123', inviteCode: 'limits-invite' }, '/api/auth/session'));
    id = (await r.json()).user.id;
    cookie = ck(r);
  });
  after(() => {
    process.chdir(originalCwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  it('a realistic meal still saves unchanged (name, grams, HH:MM, a small photo)', async () => {
    const photo = 'data:image/jpeg;base64,' + 'A'.repeat(80_000);
    const { status, saved } = await upsert('ok-1', { mealTime: '13:30', photoDataUrls: [photo], photoDataUrl: photo });
    assert.equal(status, 200);
    assert.equal(saved.items[0].name, 'אורז');
    assert.equal(saved.mealTime, '13:30');
    assert.equal(saved.photoDataUrls.length, 1);
    assert.equal(saved.photoDataUrl, photo);
  });

  it('trainee cannot author coach feedback, also not on a meal that does not exist yet', async () => {
    const { saved } = await upsert('fb-1', { coachFeedback: 'מאמן אומר טוב', coachFeedbackAuthor: 'המאמן', coachFeedbackAt: '10:00' });
    assert.equal(saved.coachFeedback, undefined);
    assert.equal(saved.coachFeedbackAuthor, undefined);
    assert.equal(saved.coachFeedbackAt, undefined);
    // and a feedback the coach really wrote survives a trainee save that carries a different one
    await store.updateTraineeAtomic(id, (t) => ({ ...t, logs: { ...t.logs, [today]: { ...t.logs[today], meals: { ...t.logs[today].meals, 'fb-1': { ...t.logs[today].meals['fb-1'], coachFeedback: 'אמיתי', coachFeedbackAuthor: 'דנה', coachFeedbackAt: '11:00' } } } } }));
    const again = await upsert('fb-1', { coachFeedback: 'מזויף' });
    assert.equal(again.saved.coachFeedback, 'אמיתי');
  });

  it('item name, mealTime and photos are bounded', async () => {
    const long = await upsert('lim-1', { items: [item({ name: 'ש'.repeat(20000) })] });
    assert.equal(long.saved.items[0].name.length, MAX_ITEM_NAME_CHARS);
    assert.equal((await upsert('lim-2', { mealTime: '99:99<script>' })).saved.mealTime, undefined);
    assert.equal((await upsert('lim-3', { mealTime: '7:05' })).saved.mealTime, '07:05');
    const many = Array.from({ length: 50 }, (_, i) => 'data:image/jpeg;base64,' + String(i).padStart(6, '0') + 'A'.repeat(500));
    assert.equal((await upsert('lim-4', { photoDataUrls: many })).saved.photoDataUrls.length, MAX_MEAL_PHOTOS);
    const mixed = await upsert('lim-5', { photoDataUrls: ['javascript:alert(1)', 'http://evil.example/x.png', 'https://evil.example/x.png', 'data:image/jpeg;base64,' + 'A'.repeat(3_000_000), 'https://fitness-media.spot-base.com/ok.png', '/api/media/view?path=a%2Fb.jpg'] });
    assert.deepEqual(mixed.saved.photoDataUrls, ['https://fitness-media.spot-base.com/ok.png', '/api/media/view?path=a%2Fb.jpg']);
  });

  it('photos and mealTime are guarded also when the items did not change (no history entry is written)', async () => {
    const first = await upsert('same-1', {});
    const items = first.saved.items;
    const hist = first.saved.history;
    // The official client adds its OWN history event to each save; the server then writes no diff entry of its own.
    const ownEvent = { ...hist[0], id: 'client-ev-' + Date.now() };
    const r = await post({ action: 'upsert-meal-slot', date: today, mealSlotId: 'same-1', meal: { mealSlotId: 'same-1', items, history: [ownEvent, ...hist], mealTime: '99:99<x>', photoDataUrls: ['https://tracker.example/pixel.png', 'https://fitness-media.spot-base.com/ok.png'], photoStore: { a: 'https://tracker.example/p2.png' } } });
    assert.equal(r.status, 200);
    const saved = (await meals())['same-1'];
    assert.deepEqual(saved.photoDataUrls, ['https://fitness-media.spot-base.com/ok.png']);
    assert.notEqual(saved.photoDataUrl, 'https://tracker.example/pixel.png');
    assert.equal(saved.mealTime, undefined);
    // only the allowed photo is registered (meal history versions point to it)
    assert.deepEqual(Object.values(saved.photoStore || {}), ['https://fitness-media.spot-base.com/ok.png']);
  });

  it('photos move between meals: an emptied source stays empty, and an old photo host is accepted in the target', async () => {
    const legacy = 'https://old-host.example/legacy.jpg';
    const ours = '/api/media/view?path=trainees%2Fx%2Fa.jpg';
    await upsert('mv-src', {});
    await store.updateTraineeAtomic(id, (t) => ({ ...t, logs: { ...t.logs, [today]: { ...t.logs[today], meals: { ...t.logs[today].meals, 'mv-src': { ...t.logs[today].meals['mv-src'], photoDataUrl: ours, photoDataUrls: [ours, legacy], photoStore: { h1: ours, h2: legacy }, photoMetas: [{ hash: 'h1', angle: 'unset' }], chat: [] } } } } } as never));
    const dst = await upsert('mv-dst', { photoDataUrl: ours, photoDataUrls: [ours, legacy] });
    assert.deepEqual(dst.saved.photoDataUrls, [ours, legacy]);
    // what the app sends: same items, no photos, the store left out because it did not change
    const src = (await meals())['mv-src'];
    const res = await post({ action: 'upsert-meal-slot', date: today, mealSlotId: 'mv-src', meal: { mealSlotId: 'mv-src', items: src.items, photoDataUrls: [], photoMetas: src.photoMetas } });
    assert.equal(res.status, 200);
    const after = (await meals())['mv-src'];
    assert.deepEqual(resolveMealPhotos(after), []);
    assert.deepEqual(after.photoStore, { h1: ours, h2: legacy }, 'history thumbnails keep their photos');
    // emptied of food too, and then logged again
    for (const items of [[], [item()]]) {
      await post({ action: 'upsert-meal-slot', date: today, mealSlotId: 'mv-src', meal: { mealSlotId: 'mv-src', items, photoDataUrls: [] } });
      assert.deepEqual(resolveMealPhotos((await meals())['mv-src']), []);
    }
  });

  it('an old stored item above today\'s limits is not rewritten when the trainee did not touch it', async () => {
    await upsert('old-1', {});
    const huge = { id: 'old-item', name: 'סיר', grams: 9000, macros: { calories: 15000, protein: 1, carbs: 1, fat: 1 } };
    await store.updateTraineeAtomic(id, (t) => ({ ...t, logs: { ...t.logs, [today]: { ...t.logs[today], meals: { ...t.logs[today].meals, 'old-1': { ...t.logs[today].meals['old-1'], items: [huge] } } } } } as never));
    const stored = (await meals())['old-1'];
    const r = await post({ action: 'upsert-meal-slot', date: today, mealSlotId: 'old-1', meal: { ...stored, items: JSON.parse(JSON.stringify(stored.items)) } });
    assert.equal(r.status, 200);
    const after = (await meals())['old-1'];
    assert.equal(after.items[0].grams, 9000);
    assert.equal(after.items[0].macros.calories, 15000);
    assert.equal((after.history || []).length, (stored.history || []).length, 'no trainee edit is logged');
    // a real change to it is clamped
    const changed = await post({ action: 'upsert-meal-slot', date: today, mealSlotId: 'old-1', meal: { ...stored, items: [{ ...huge, grams: 9500 }] } });
    assert.equal(changed.status, 200);
    assert.ok((await meals())['old-1'].items[0].grams <= 5000);
  });

  it('a trainee cannot mark an item as coach-edited', async () => {
    const { saved } = await upsert('mk-1', { items: [item({ coachBadge: 'edited', coachEditedBy: 'המאמן', coachPrevSummary: 'x' })] });
    assert.equal(saved.items[0].coachBadge, undefined);
    assert.equal(saved.items[0].coachEditedBy, undefined);
  });

  it(`meals per day are capped at ${MAX_MEALS_PER_DAY}`, async () => {
    let refused = 0;
    for (let i = 0; i < MAX_MEALS_PER_DAY + 5; i++) {
      const r = await post({ action: 'upsert-meal-slot', date: today, mealSlotId: `many-${i}`, meal: { mealSlotId: `many-${i}`, items: [item()] } });
      if (r.status !== 200) refused++;
    }
    assert.ok(refused >= 5, `refused ${refused}`);
    assert.ok(Object.keys(await meals()).length <= MAX_MEALS_PER_DAY);
    // editing an existing meal is still fine at the cap
    assert.equal((await post({ action: 'upsert-meal-slot', date: today, mealSlotId: 'ok-1', meal: { mealSlotId: 'ok-1', items: [item()] } })).status, 200);
  });

  it('patch-day-metrics ignores isObservationDay and waterGoal from a trainee (other fields still apply)', async () => {
    const res = await post({ action: 'patch-day-metrics', date: today, patch: { isObservationDay: true, waterGoal: 30, waterCups: 4 } });
    assert.equal(res.status, 200);
    const d = (await store.getSingleTraineeFromServer(id))!.logs[today] as any;
    assert.equal(d.isObservationDay, undefined);
    assert.notEqual(d.waterGoal, 30);
    assert.equal(d.waterCups, 4);
  });
});
