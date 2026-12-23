/**
 * H60: the trainee self-sync answers by sections. In-process, local-file store.
 * The property that matters: a full answer, then a partial one rebuilt on the client, equals a fresh full answer.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-syncdelta-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'sync-delta-secret';
env.COACH_EMAIL = 'admin@sd.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'sd-invite';

type Handler = (req: NextRequest) => Promise<Response> | Response;
let data: Record<string, Handler>;
let sd: typeof import('../syncDelta');
let n = 0;
let tc = '';
let tc2 = '';
let ac = '';
const DATE = new Date().toISOString().slice(0, 10);

function mk(url: string, method: string, ck: string, body?: unknown, extra: Record<string, string> = {}) {
  const headers: Record<string, string> = { 'x-real-ip': `192.0.9.${(n++ % 250) + 1}`, cookie: ck, ...extra };
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
}
const cookieOf = (r: Response) => r.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
const sync = async (manifest?: string) => {
  const res = await data.GET(mk(`/api/data?t=${n}&windowDays=14`, 'GET', tc, undefined, manifest !== undefined ? { [sd.SYNC_MANIFEST_HEADER]: manifest } : {}));
  assert.equal(res.status, 200);
  return { json: (await res.json()) as Record<string, any>, kb: Number(res.headers.get('x-spot-payload-kb')) };
};
const item = (id: string, kcal: number) => ({ id, name: id, grams: 100, quantity: 1, unitLabel: 'גרם', source: 'manual', macros: { calories: kcal, protein: 1, carbs: 1, fat: 1 } });

before(async () => {
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  data = (await import('../../app/api/data/route')) as unknown as Record<string, Handler>;
  sd = await import('../syncDelta');
  const reg = await sess.POST(mk('/api/auth/session', 'POST', '', { action: 'register', name: 'SD', email: 't@sd.test', password: 'Trainee-Pass-1', inviteCode: 'sd-invite' }));
  tc = cookieOf(reg);
  const reg2 = await sess.POST(mk('/api/auth/session', 'POST', '', { action: 'register', name: 'SD2', email: 't2@sd.test', password: 'Trainee-Pass-1', inviteCode: 'sd-invite' }));
  tc2 = cookieOf(reg2);
  ac = cookieOf(await sess.POST(mk('/api/auth/session', 'POST', '', { action: 'login', email: 'admin@sd.test', password: 'Admin-Pass-1' })));
  const save = await data.POST(mk('/api/data', 'POST', tc, { action: 'upsert-meal-slot', date: DATE, mealSlotId: 'b', meal: { mealSlotId: 'b', items: [item('a', 100)], updatedAt: '09:00' } }));
  assert.equal(save.status, 200, await save.clone().text());
});
after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('trainee sync by sections', () => {
  it('no header: the old full answer, no hashes', async () => {
    const { json } = await sync();
    assert.ok(Array.isArray(json.trainees));
    assert.equal(json.sectionHashes, undefined);
    assert.equal(json.partial, undefined);
  });

  it('empty manifest: full answer with hashes; claimed manifest after a write: only the changed day; rebuild equals a full answer', async () => {
    const first = (await sync(sd.encodeSyncManifest('w14', {}))).json;
    assert.ok(Array.isArray(first.trainees));
    assert.ok(first.sectionHashes[`L:${DATE}`]);
    const self1 = first.trainees[0];
    const shared1: Record<string, unknown> = {};
    for (const k of ['globalQuickChips', 'groupQuickChips', 'globalCustomFoods', 'sharedCoachCustomFoods', 'semanticSearchEnabled']) shared1[k] = first[k];
    const memo = sd.memoAfterApply(first.sectionHashes, self1, shared1);

    // nothing changed: an empty partial
    const same = (await sync(sd.encodeSyncManifest('w14', sd.claimableHashes(memo, self1, shared1)))).json;
    assert.equal(same.partial, true);
    assert.deepEqual(same.changed, {});

    // a write to one meal
    const save = await data.POST(mk('/api/data', 'POST', tc, { action: 'upsert-meal-slot', date: DATE, mealSlotId: 'l', meal: { mealSlotId: 'l', items: [item('b', 300)], updatedAt: '13:00' } }));
    assert.equal(save.status, 200);
    const part = await sync(sd.encodeSyncManifest('w14', sd.claimableHashes(memo, self1, shared1)));
    assert.equal(part.json.partial, true);
    const changedKeys = Object.keys(part.json.changed);
    assert.ok(changedKeys.includes(`L:${DATE}`), changedKeys.join());
    assert.ok(!changedKeys.includes('T:savedMeals') && !changedKeys.includes('@globalCustomFoods'), changedKeys.join());
    const rebuilt = sd.rebuildFromPartial(part.json as never, self1, shared1)!;
    const fresh = (await sync()).json;
    assert.deepEqual(rebuilt.trainee, fresh.trainees[0], 'partial + local = a fresh full answer');
    for (const k of Object.keys(shared1)) assert.deepEqual(rebuilt.extras[k], fresh[k], k);
  });

  it('push history held by the client (phs) is left out of the sections, and the merge puts it back', async () => {
    const store = await import('../serverStore');
    const { mergeHydratedTraineeFieldsForRoster } = await import('../traineeSanitize');
    const push = (id: string) => ({ id, title: 't', body: 'b', sentAt: '2026-12-20T10:00:00.000Z' });
    const ask = async (manifest: string, phs = '') =>
      (await (await data.GET(mk(`/api/data?t=${n}&windowDays=14${phs ? `&phs=${phs}` : ''}`, 'GET', tc, undefined, { [sd.SYNC_MANIFEST_HEADER]: manifest }))).json()) as Record<string, any>;
    const id = (await sync()).json.trainees[0].id;
    await store.updateTraineeAtomic(id, (t) => ({ ...t, pushHistory: [push('p1')] as never }));
    const first = await ask(sd.encodeSyncManifest('w14', {}));
    const self = first.trainees[0];
    assert.equal(self.pushHistory.length, 1);
    const memo = sd.memoAfterApply(first.sectionHashes, self, {});
    const claims = () => sd.encodeSyncManifest('w14', sd.claimableHashes(memo, self, {}));

    const held = await ask(claims(), self.pushHistorySig);
    assert.equal(held.partial, true);
    assert.ok(!('T:pushHistory' in held.sectionHashes));
    const rebuilt = sd.rebuildFromPartial(held as never, self, {})!.trainee;
    assert.deepEqual(mergeHydratedTraineeFieldsForRoster([rebuilt], [self])[0].pushHistory, self.pushHistory);

    await store.updateTraineeAtomic(id, (t) => ({ ...t, pushHistory: [push('p2'), push('p1')] as never }));
    const changed = await ask(claims(), self.pushHistorySig);
    assert.equal(sd.rebuildFromPartial(changed as never, self, {})!.trainee.pushHistory!.length, 2, 'a new push arrives');
  });

  it('a manifest for another window, or a malformed one, gets the full answer', async () => {
    assert.ok(Array.isArray((await sync('v1|w30|T:id~abcdef')).json.trainees));
    assert.ok(Array.isArray((await sync('garbage')).json.trainees));
  });
});

describe('coach/admin roster sync by sections', () => {
  const NOT_SHARED = new Set(['trainees', 'syncVersion', 'role', 'dbError', 'sectionHashes', 'rosterOldBefore', 'partial', 'changed']);
  const roster = async (manifest?: string, preview = '') => {
    const q = preview ? `&previewTraineeId=${encodeURIComponent(preview)}` : '';
    const res = await data.GET(mk(`/api/data?t=${n}${q}`, 'GET', ac, undefined, manifest !== undefined ? { [sd.SYNC_MANIFEST_HEADER]: manifest } : {}));
    assert.equal(res.status, 200);
    return (await res.json()) as Record<string, any>;
  };
  const sharedOf = (j: Record<string, any>) => Object.fromEntries(Object.entries(j).filter(([k]) => !NOT_SHARED.has(k)));
  const memoOf = (j: Record<string, any>, preview = '') =>
    sd.rosterMemoFromAnswer(j.sectionHashes, j.trainees, preview, sharedOf(j), j.rosterOldBefore);
  const write = async (ck: string, slot: string, kcal: number) => {
    const r = await data.POST(mk('/api/data', 'POST', ck, { action: 'upsert-meal-slot', date: DATE, mealSlotId: slot, meal: { mealSlotId: slot, items: [item(`${slot}-${kcal}`, kcal)], updatedAt: '10:00' } }));
    assert.equal(r.status, 200, await r.clone().text());
  };
  const assertRebuildEqualsFresh = async (part: Record<string, any>, memo: import('../syncDelta').RosterMemo, preview = '') => {
    const rebuilt = sd.rebuildRosterFromPartial(part as never, memo);
    assert.ok(rebuilt, 'rebuild succeeded');
    const fresh = await roster(undefined, preview);
    assert.deepEqual(rebuilt!.trainees, fresh.trainees, 'partial + received = a fresh full answer (trainees)');
    assert.deepEqual(rebuilt!.shared, JSON.parse(JSON.stringify(sharedOf(fresh))), 'shared lists');
  };

  it('no header: the old full answer; empty manifest: full answer with hashes', async () => {
    const plain = await roster();
    assert.ok(Array.isArray(plain.trainees) && plain.trainees.length >= 2);
    assert.equal(plain.sectionHashes, undefined);
    const first = await roster(sd.encodeSyncManifest(sd.ROSTER_SCOPE, {}));
    assert.ok(first.sectionHashes && typeof first.rosterOldBefore === 'string');
    assert.equal(Object.keys(first.sectionHashes).filter((k) => k.startsWith('R:')).length, first.trainees.length);
  });

  it('a trainee write: only that roster entry comes back, and the rebuild equals a fresh full answer', async () => {
    const first = await roster(sd.encodeSyncManifest(sd.ROSTER_SCOPE, {}));
    const memo = memoOf(first);
    const same = await roster(sd.encodeSyncManifest(sd.ROSTER_SCOPE, sd.rosterClaimableHashes(memo)));
    assert.equal(same.partial, true);
    assert.deepEqual(same.changed, {});
    assert.equal(same.trainees, undefined);

    await write(tc2, 'd', 444);
    const t2 = first.trainees.find((t: { name: string }) => t.name === 'SD2');
    const part = await roster(sd.encodeSyncManifest(sd.ROSTER_SCOPE, sd.rosterClaimableHashes(memo)));
    assert.equal(part.partial, true);
    assert.deepEqual(Object.keys(part.changed), [`R:${sd.idHash(t2.id)}`]);
    await assertRebuildEqualsFresh(part, memo);
  });

  it('preview: the previewed trainee by days; a preview switch sends only the preview sections', async () => {
    const plain = await roster();
    const t1 = plain.trainees.find((t: { name: string }) => t.name === 'SD');
    const t2 = plain.trainees.find((t: { name: string }) => t.name === 'SD2');
    const noPreview = await roster(sd.encodeSyncManifest(sd.ROSTER_SCOPE, {}));
    const memo0 = memoOf(noPreview);

    const switched = await roster(sd.encodeSyncManifest(sd.ROSTER_SCOPE, sd.rosterClaimableHashes(memo0)), t1.id);
    assert.equal(switched.partial, true);
    const keys = Object.keys(switched.changed);
    assert.ok(keys.includes('P:meta') && keys.includes(`P:${DATE}`), keys.join());
    assert.ok(!keys.includes(`R:${sd.idHash(t2.id)}`), 'the other trainee is not resent');
    assert.ok(!keys.some((k) => k.startsWith('@')), 'shared lists are not resent');
    await assertRebuildEqualsFresh(switched, memo0, t1.id);

    const rebuilt = sd.rebuildRosterFromPartial(switched as never, memo0)!;
    const memo1 = sd.rosterMemoFromAnswer(switched.sectionHashes, rebuilt.trainees, t1.id, rebuilt.shared, switched.rosterOldBefore);
    await write(tc, 'e', 555);
    const part = await roster(sd.encodeSyncManifest(sd.ROSTER_SCOPE, sd.rosterClaimableHashes(memo1)), t1.id);
    const pk = Object.keys(part.changed);
    assert.ok(pk.includes(`P:${DATE}`), pk.join());
    assert.ok(!pk.includes(`R:${sd.idHash(t2.id)}`), pk.join());
    await assertRebuildEqualsFresh(part, memo1, t1.id);
  });

  it('a manifest for another scope gets the full answer; a missing section makes the rebuild fail (client asks again)', async () => {
    assert.ok(Array.isArray((await roster('v1|w14|R:abcdefgh~abcdef')).trainees));
    const first = await roster(sd.encodeSyncManifest(sd.ROSTER_SCOPE, {}));
    const memo = memoOf(first);
    const part = await roster(sd.encodeSyncManifest(sd.ROSTER_SCOPE, sd.rosterClaimableHashes(memo)));
    const [k] = [...memo.keys()];
    memo.delete(k);
    assert.equal(sd.rebuildRosterFromPartial(part as never, memo), null);
  });
});
