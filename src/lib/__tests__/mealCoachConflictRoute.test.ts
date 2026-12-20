/**
 * P5: a trainee save based on a version older than a coach edit is refused (412) instead of silently
 * overwriting the coach, unless the trainee explicitly overrides. In-process, local-file store.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-coachconf-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'coach-conflict-secret';
env.COACH_EMAIL = 'admin@cc.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'cc-invite';

type Handler = (req: NextRequest) => Promise<Response> | Response;
let data: Record<string, Handler>;
let n = 0;
let tc = '';
let ac = '';
let tid = '';
const DATE = new Date().toISOString().slice(0, 10);

function mk(url: string, method: string, ck: string, body?: unknown) {
  const headers: Record<string, string> = { 'x-real-ip': `192.0.5.${(n++ % 250) + 1}`, cookie: ck };
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
}
const cookieOf = (r: Response) => r.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
// As the meal page does: the sync carries a lite history, the meal's full history is loaded on open.
const readMeal = async (slot: string) => {
  const t = (await (await data.GET(mk('/api/data', 'GET', tc))).json()).trainees[0];
  const meal = t.logs[DATE]?.meals?.[slot];
  if (!meal) return meal;
  const full = await (await data.GET(mk(`/api/data?mealHistory=1&date=${DATE}&slot=${slot}`, 'GET', tc))).json();
  return { ...meal, history: full.history };
};
const it0 = (id: string, name: string, kcal: number) => ({
  id, name, grams: 100, quantity: 1, unitLabel: 'g', macros: { calories: kcal, protein: 1, carbs: 1, fat: 1 },
});
const evt = (id: string) => ({
  id, timestamp: new Date().toISOString(), timeLabel: '10:00', kind: 'manual_edit', actorId: tid,
  actorName: 'T', actorRole: 'trainee', summary: 's',
});
const traineeSave = (slot: string, items: unknown[], extra: Record<string, unknown> = {}, evId = `mh-${n}`) =>
  data.POST(
    mk('/api/data', 'POST', tc, {
      action: 'upsert-meal-slot', date: DATE, mealSlotId: slot,
      meal: { mealSlotId: slot, items, updatedAt: '09:00', history: [evt(evId)] }, ...extra,
    })
  );
const coachSave = async (slot: string, items: unknown[]) => {
  const cur = await readMeal(slot);
  return data.POST(
    mk('/api/data', 'POST', ac, { action: 'upsert-meal-slot', traineeId: tid, date: DATE, mealSlotId: slot, meal: { ...cur, items } })
  );
};

before(async () => {
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  data = (await import('../../app/api/data/route')) as unknown as Record<string, Handler>;
  const reg = await sess.POST(mk('/api/auth/session', 'POST', '', { action: 'register', name: 'CC', email: 't@cc.test', password: 'Trainee-Pass-1', inviteCode: 'cc-invite' }));
  tid = (await reg.json()).user.id;
  tc = cookieOf(reg);
  ac = cookieOf(await sess.POST(mk('/api/auth/session', 'POST', '', { action: 'login', email: 'admin@cc.test', password: 'Admin-Pass-1' })));
});
after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('both directions (412)', () => {
  it('a save that does not touch the history (no history field) is still checked by the known coach event id', async () => {
    await traineeSave('m6', [it0('a', 'אורז', 200)], { baseCoachEventId: '' });
    await coachSave('m6', [it0('c', 'עוף', 300)]);
    const coachEv = (await readMeal('m6')).history.find((h: any) => h.actorRole !== 'trainee');
    const noHistory = (known: string, extra: Record<string, unknown> = {}) =>
      data.POST(
        mk('/api/data', 'POST', tc, {
          action: 'upsert-meal-slot', date: DATE, mealSlotId: 'm6',
          meal: { mealSlotId: 'm6', items: [it0('a', 'אורז', 200), it0('p', 'תמונה', 0)], updatedAt: '09:30' },
          baseCoachEventId: known, ...extra,
        })
      );
    assert.equal((await noHistory('')).status, 412, 'photo-only style save from a stale client');
    assert.equal((await noHistory(coachEv.id)).status, 200, 'client that knows the coach event');
  });

  it('a coach/admin save from a stale view is refused when the trainee changed the meal meanwhile', async () => {
    await traineeSave('m5', [it0('a', 'אורז', 200)], { baseCoachEventId: '' });
    await sleep(5);
    const coachView = await readMeal('m5');
    const known = [...coachView.history].find((h: any) => h.actorRole === 'trainee').id;
    await sleep(5);
    await traineeSave('m5', [it0('a', 'אורז', 200), it0('b', 'תפוח', 80)], { baseCoachEventId: '' });

    const coachStale = (extra: Record<string, unknown> = {}) =>
      data.POST(
        mk('/api/data', 'POST', ac, {
          action: 'upsert-meal-slot', traineeId: tid, date: DATE, mealSlotId: 'm5',
          meal: { ...coachView, items: [it0('c', 'עוף', 300)] }, baseTraineeEventId: known, ...extra,
        })
      );
    const refused = await coachStale();
    assert.equal(refused.status, 412);
    const body = await refused.json();
    assert.equal(body.code, 'MEAL_EDITED_BY_TRAINEE');
    assert.deepEqual((await readMeal('m5')).items.map((i: any) => i.name), ['אורז', 'תפוח'], 'trainee version untouched');

    assert.equal((await coachStale({ overrideConcurrentEdit: true })).status, 200);
    assert.deepEqual((await readMeal('m5')).items.map((i: any) => i.name), ['עוף']);
  });

  it('coach saves without the marker (legacy / no history loaded) are never blocked', async () => {
    await traineeSave('m7', [it0('a', 'אורז', 200)], { baseCoachEventId: '' });
    const view = await readMeal('m7');
    await sleep(5);
    await traineeSave('m7', [it0('b', 'לחם', 90)], { baseCoachEventId: '' });
    const res = await data.POST(
      mk('/api/data', 'POST', ac, { action: 'upsert-meal-slot', traineeId: tid, date: DATE, mealSlotId: 'm7', meal: { ...view, items: [it0('c', 'עוף', 300)] } })
    );
    assert.equal(res.status, 200);
  });

  it('the old override flag name is still accepted', async () => {
    await traineeSave('m8', [it0('a', 'אורז', 200)], { baseCoachEventId: '' });
    await coachSave('m8', [it0('c', 'עוף', 300)]);
    assert.equal((await traineeSave('m8', [it0('a', 'אורז', 200)], { baseCoachEventId: '', overrideCoachEdit: true })).status, 200);
  });
});

describe('trainee save vs coach edit (412)', () => {
  it('refuses a stale save, keeps the coach version, and accepts an explicit override', async () => {
    assert.equal((await traineeSave('m1', [it0('a', 'אורז', 200)], { baseCoachEventId: '' })).status, 200);
    assert.equal((await coachSave('m1', [it0('c', 'עוף', 300)])).status, 200);

    // the trainee's queued change was made before the coach edit (client knew no coach event)
    const stale = await traineeSave('m1', [it0('a', 'אורז', 200), it0('b', 'תפוח', 80)], { baseCoachEventId: '' });
    assert.equal(stale.status, 412);
    const body = await stale.json();
    assert.equal(body.code, 'MEAL_EDITED_BY_COACH');
    const coachEv = (await readMeal('m1')).history.find((h: any) => h.actorRole !== 'trainee');
    assert.equal(body.conflictEventId, coachEv.id, 'the answer names the coach event so a decision applies to that edit only');
    assert.deepEqual((await readMeal('m1')).items.map((i: any) => i.name), ['עוף'], 'coach version untouched');

    const forced = await traineeSave('m1', [it0('a', 'אורז', 200), it0('b', 'תפוח', 80)], { baseCoachEventId: '', overrideConcurrentEdit: true });
    assert.equal(forced.status, 200);
    assert.deepEqual((await readMeal('m1')).items.map((i: any) => i.name), ['אורז', 'תפוח']);
  });

  it('a client that has seen the coach edit saves normally', async () => {
    await traineeSave('m2', [it0('a', 'אורז', 200)], { baseCoachEventId: '' });
    await coachSave('m2', [it0('c', 'עוף', 300)]);
    const known = (await readMeal('m2')).history.find((h: any) => h.actorRole !== 'trainee').id;
    const ok = await traineeSave('m2', [it0('c', 'עוף', 300), it0('b', 'תפוח', 80)], { baseCoachEventId: known });
    assert.equal(ok.status, 200);
    assert.equal((await readMeal('m2')).items.length, 2);
  });

  it('legacy clients (no field) and meals without coach events are never blocked', async () => {
    assert.equal((await traineeSave('m3', [it0('a', 'אורז', 200)])).status, 200);
    assert.equal((await traineeSave('m3', [it0('a', 'אורז', 250)], { baseCoachEventId: '' })).status, 200);
    await coachSave('m3', [it0('c', 'עוף', 300)]);
    assert.equal((await traineeSave('m3', [it0('d', 'לחם', 90)])).status, 200, 'no baseCoachEventId = legacy client, no check');
  });

  it('a coach save is never blocked by this check', async () => {
    await traineeSave('m4', [it0('a', 'אורז', 200)], { baseCoachEventId: '' });
    assert.equal((await coachSave('m4', [it0('c', 'עוף', 300)])).status, 200);
    assert.equal((await coachSave('m4', [it0('e', 'דג', 250)])).status, 200);
  });
});

describe('what the user sees and what history keeps', () => {
  const rollbackTo = (ck: string, slot: string, entryId: string) =>
    data.POST(mk('/api/data', 'POST', ck, { action: 'rollback-meal-history', traineeId: tid, date: DATE, mealSlotId: slot, historyEntryId: entryId }));

  it('the 412 carries the stored (coach) version and the coach events the client has not seen', async () => {
    await traineeSave('d1', [it0('a', 'אורז', 200)], { baseCoachEventId: '' });
    await coachSave('d1', [it0('c', 'עוף', 300), it0('e', 'ברוקולי', 40)]);
    const res = await traineeSave('d1', [it0('a', 'אורז', 200), it0('b', 'תפוח', 80)], { baseCoachEventId: '' });
    assert.equal(res.status, 412);
    const { detail } = await res.json();
    assert.deepEqual(detail.items.map((i: any) => [i.name, i.calories]), [['עוף', 300], ['ברוקולי', 40]]);
    assert.ok(detail.events.length >= 1);
    const ev = detail.events[0];
    assert.notEqual(ev.actorRole, 'trainee');
    assert.ok(ev.actorName && ev.timestamp && ev.summary);
    assert.ok(ev.changes.some((c: any) => c.name === 'עוף' && c.kind === 'added'));
    assert.ok(ev.changes.some((c: any) => c.name === 'אורז' && c.kind === 'removed'));
    assert.ok(JSON.stringify(detail).length < 6000, 'compact: only sent on a conflict');
  });

  it('keep mine: the coach version is saved in the history as a restorable snapshot and mine is current', async () => {
    await traineeSave('d2', [it0('a', 'אורז', 200)], { baseCoachEventId: '' });
    await coachSave('d2', [it0('c', 'עוף', 300)]);
    const forced = await traineeSave('d2', [it0('a', 'אורז', 200), it0('b', 'תפוח', 80)], { baseCoachEventId: '', overrideConcurrentEdit: true });
    assert.equal(forced.status, 200);
    const m = await readMeal('d2');
    assert.deepEqual(m.items.map((i: any) => i.name), ['אורז', 'תפוח']);
    const ev = m.history.find((h: any) => h.kind === 'conflict_override');
    assert.ok(ev, 'a conflict_override event exists');
    assert.deepEqual(ev.itemsSnapshot.map((i: any) => i.name), ['עוף'], 'the replaced coach version');
    assert.equal(ev.actorRole, 'trainee');
    // and it really can be brought back
    assert.equal((await rollbackTo(tc, 'd2', ev.id)).status, 200);
    assert.deepEqual((await readMeal('d2')).items.map((i: any) => i.name), ['עוף']);
  });

  it('take theirs: nothing but the history changes, and the trainee version is saved there and restorable', async () => {
    await traineeSave('d3', [it0('a', 'אורז', 200)], { baseCoachEventId: '' });
    await coachSave('d3', [it0('c', 'עוף', 300)]);
    const before = await readMeal('d3');
    const key = { 'x-idempotency-key': 'discard-1' };
    const post = () =>
      data.POST(
        new NextRequest('http://localhost/api/data', {
          method: 'POST',
          headers: { cookie: tc, 'content-type': 'application/json', 'x-real-ip': `192.0.6.${(n++ % 250) + 1}`, ...key },
          body: JSON.stringify({
            action: 'upsert-meal-slot', date: DATE, mealSlotId: 'd3',
            meal: { mealSlotId: 'd3', items: [it0('a', 'אורז', 200), it0('b', 'תפוח', 80)], mealTime: '08:15', updatedAt: '09:00', history: [evt('mh-d3')] },
            baseCoachEventId: '', discardConflictingEdit: true,
          }),
        })
      );
    const res = await post();
    assert.equal(res.status, 200);
    assert.equal((await res.json()).discarded, true);
    const after = await readMeal('d3');
    assert.deepEqual(after.items, before.items, 'the stored (coach) items are untouched');
    const ev = after.history.find((h: any) => h.kind === 'conflict_discard');
    assert.ok(ev, 'a conflict_discard event exists');
    assert.deepEqual(ev.itemsSnapshot.map((i: any) => i.name), ['אורז', 'תפוח'], 'the trainee version');
    assert.equal(ev.mealTimeSnapshot, '08:15');
    const replay = await post();
    assert.equal(replay.status, 200);
    assert.equal((await readMeal('d3')).history.filter((h: any) => h.kind === 'conflict_discard').length, 1, 'replay is idempotent');
    assert.equal((await rollbackTo(tc, 'd3', ev.id)).status, 200);
    assert.deepEqual((await readMeal('d3')).items.map((i: any) => i.name), ['אורז', 'תפוח']);
  });

  it('the coach direction keeps the replaced trainee version too, and a discarded coach version is stored', async () => {
    await traineeSave('d4', [it0('a', 'אורז', 200)], { baseCoachEventId: '' });
    await sleep(5);
    const coachView = await readMeal('d4');
    const known = coachView.history.find((h: any) => h.actorRole === 'trainee').id;
    await sleep(5);
    await traineeSave('d4', [it0('a', 'אורז', 200), it0('b', 'תפוח', 80)], { baseCoachEventId: '' });
    const coachPost = (extra: Record<string, unknown>) =>
      data.POST(mk('/api/data', 'POST', ac, { action: 'upsert-meal-slot', traineeId: tid, date: DATE, mealSlotId: 'd4', meal: { ...coachView, items: [it0('c', 'עוף', 300)] }, baseTraineeEventId: known, ...extra }));
    const refused = await coachPost({});
    assert.equal(refused.status, 412);
    const { detail } = await refused.json();
    assert.deepEqual(detail.items.map((i: any) => i.name), ['אורז', 'תפוח'], 'the trainee version is shown to the coach');
    assert.ok(detail.events.every((e: any) => e.actorRole === 'trainee'));

    assert.equal((await coachPost({ discardConflictingEdit: true })).status, 200);
    let m = await readMeal('d4');
    assert.deepEqual(m.items.map((i: any) => i.name), ['אורז', 'תפוח'], 'coach chose the trainee version');
    const discard = m.history.find((h: any) => h.kind === 'conflict_discard');
    assert.deepEqual(discard.itemsSnapshot.map((i: any) => i.name), ['עוף']);
    assert.notEqual(discard.actorRole, 'trainee');

    assert.equal((await coachPost({ overrideConcurrentEdit: true })).status, 200);
    m = await readMeal('d4');
    assert.deepEqual(m.items.map((i: any) => i.name), ['עוף']);
    const override = m.history.find((h: any) => h.kind === 'conflict_override');
    assert.deepEqual(override.itemsSnapshot.map((i: any) => i.name), ['אורז', 'תפוח'], 'the replaced trainee version is kept');
  });

  it('a trainee client can never plant conflict events itself', async () => {
    await traineeSave('d5', [it0('a', 'אורז', 200)], { baseCoachEventId: '' });
    const res = await data.POST(
      mk('/api/data', 'POST', tc, {
        action: 'upsert-meal-slot', date: DATE, mealSlotId: 'd5', baseCoachEventId: '',
        meal: { mealSlotId: 'd5', items: [it0('a', 'אורז', 250)], updatedAt: '09:00', history: [evt('mh-d5'), { ...evt('forged-cf'), kind: 'conflict_override', itemsSnapshot: [it0('z', 'x', 1)] }] },
      })
    );
    assert.equal(res.status, 200);
    assert.ok(!(await readMeal('d5')).history.some((h: any) => h.id === 'forged-cf'));
  });
});

describe('review findings: feedback, unchanged coach saves, missing meals', () => {
  const addFeedback = (slot: string, text: string) =>
    data.POST(mk('/api/data', 'POST', ac, { action: 'add-coach-feedback', traineeId: tid, date: DATE, mealSlotId: slot, feedback: text }));

  it('a trainee save never erases the coach\'s feedback text (keep mine, and a normal stale save)', async () => {
    await traineeSave('f1', [it0('a', 'אורז', 200)], { baseCoachEventId: '' });
    assert.equal((await addFeedback('f1', 'תוסיף חלבון בארוחה הזו')).status, 200);
    const stored = await readMeal('f1');
    assert.equal(stored.coachFeedback, 'תוסיף חלבון בארוחה הזו');

    // stale trainee copy (no feedback in it), explicit "keep mine"
    const stale = await traineeSave('f1', [it0('a', 'אורז', 250)], { baseCoachEventId: '' });
    assert.equal(stale.status, 412);
    const { detail } = await stale.json();
    assert.equal(detail.feedback?.text, 'תוסיף חלבון בארוחה הזו', 'the 412 shows the feedback so the user knows what is at stake');
    assert.equal((await traineeSave('f1', [it0('a', 'אורז', 250)], { baseCoachEventId: '', overrideConcurrentEdit: true })).status, 200);
    assert.equal((await readMeal('f1')).coachFeedback, 'תוסיף חלבון בארוחה הזו');

    // a trainee copy that simply does not have the feedback and does not conflict (legacy client)
    assert.equal((await traineeSave('f1', [it0('a', 'אורז', 260)])).status, 200);
    const after = await readMeal('f1');
    assert.equal(after.coachFeedback, 'תוסיף חלבון בארוחה הזו');
    assert.ok(after.coachFeedbackAuthor);
  });

  it('a coach save that changes no content keeps the trainee\'s set-aside version in the history', async () => {
    await traineeSave('f2', [it0('a', 'אורז', 200)], { baseCoachEventId: '' });
    await coachSave('f2', [it0('c', 'עוף', 300)]);
    const coachView = await readMeal('f2');
    const post = () =>
      data.POST(
        mk('/api/data', 'POST', tc, {
          action: 'upsert-meal-slot', date: DATE, mealSlotId: 'f2',
          meal: { mealSlotId: 'f2', items: [it0('a', 'אורז', 200), it0('b', 'תפוח', 80)], updatedAt: '09:00', history: [evt('mh-f2')] },
          baseCoachEventId: '', discardConflictingEdit: true,
        })
      );
    assert.equal((await post()).status, 200);
    assert.ok((await readMeal('f2')).history.some((h: any) => h.kind === 'conflict_discard'));
    // the coach saves from the view loaded BEFORE that, changing nothing
    const unchanged = await data.POST(
      mk('/api/data', 'POST', ac, { action: 'upsert-meal-slot', traineeId: tid, date: DATE, mealSlotId: 'f2', meal: { ...coachView, updatedAt: '10:00' } })
    );
    assert.equal(unchanged.status, 200);
    assert.ok((await readMeal('f2')).history.some((h: any) => h.kind === 'conflict_discard'), 'the set-aside version is still there');
  });

  it('take theirs when the other side removed the meal: the meal stays empty and carries the user\'s version in its history', async () => {
    const res = await data.POST(
      mk('/api/data', 'POST', tc, {
        action: 'upsert-meal-slot', date: DATE, mealSlotId: 'f3',
        meal: { mealSlotId: 'f3', items: [it0('a', 'אורז', 200)], mealTime: '07:45', updatedAt: '09:00', history: [evt('mh-f3')] },
        baseCoachEventId: '', discardConflictingEdit: true,
      })
    );
    assert.equal(res.status, 200);
    assert.equal((await res.json()).discarded, true);
    const m = await readMeal('f3');
    assert.deepEqual(m.items, [], 'not saved against the user\'s own choice');
    const ev = m.history.find((h: any) => h.kind === 'conflict_discard');
    assert.deepEqual(ev.itemsSnapshot.map((i: any) => i.name), ['אורז']);
    assert.equal(ev.mealTimeSnapshot, '07:45');
  });
});

describe('slim answers, duplicate discards, malformed bodies', () => {
  it('rollback and restore answer with only the changed meal (no whole trainee)', async () => {
    await traineeSave('g1', [it0('a', 'אורז', 200)], { baseCoachEventId: '' });
    await coachSave('g1', [it0('c', 'עוף', 300)]);
    await traineeSave('g1', [it0('a', 'אורז', 200), it0('b', 'תפוח', 80)], { baseCoachEventId: '', overrideConcurrentEdit: true });
    const target = (await readMeal('g1')).history.find((h: any) => h.kind === 'conflict_override');
    const res = await data.POST(mk('/api/data', 'POST', tc, { action: 'rollback-meal-history', date: DATE, mealSlotId: 'g1', historyEntryId: target.id }));
    assert.equal(res.status, 200);
    const text = await res.text();
    const body = JSON.parse(text);
    assert.equal(body.trainee, undefined, 'the whole trainee is no longer returned');
    assert.equal(body.traineeId, tid);
    assert.equal(body.date, DATE);
    assert.equal(body.mealSlotId, 'g1');
    assert.deepEqual(body.meal.items.map((i: any) => i.name), ['עוף']);
    assert.ok(text.length < 8000, `compact answer (${text.length} bytes)`);
  });

  it('setting the same version aside twice in a row records it once', async () => {
    await traineeSave('g2', [it0('a', 'אורז', 200)], { baseCoachEventId: '' });
    await coachSave('g2', [it0('c', 'עוף', 300)]);
    const discard = () =>
      traineeSave('g2', [it0('a', 'אורז', 200), it0('b', 'תפוח', 80)], { baseCoachEventId: '', discardConflictingEdit: true });
    assert.equal((await discard()).status, 200);
    assert.equal((await discard()).status, 200);
    assert.equal((await readMeal('g2')).history.filter((h: any) => h.kind === 'conflict_discard').length, 1);
  });

  it('a malformed JSON body is a 400 for /api/data', async () => {
    const res = await data.POST(
      new NextRequest('http://localhost/api/data', {
        method: 'POST',
        headers: { cookie: tc, 'content-type': 'application/json', 'x-real-ip': '192.0.7.1' },
        body: '{oops',
      })
    );
    assert.equal(res.status, 400);
  });
});
