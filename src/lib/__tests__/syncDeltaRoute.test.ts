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

  it('a manifest for another window, or a malformed one, gets the full answer', async () => {
    assert.ok(Array.isArray((await sync('v1|w30|T:id~abcdef')).json.trainees));
    assert.ok(Array.isArray((await sync('garbage')).json.trainees));
  });
});
