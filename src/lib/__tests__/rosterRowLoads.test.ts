/**
 * H60, database side: the coach/admin roster sync reads only the trainee rows whose version the client lacks.
 * The real Supabase code path, against a minimal in-process PostgREST stand-in that records which rows are read whole.
 */
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { NextRequest } from 'next/server';

const env = process.env as Record<string, string | undefined>;
type Row = Record<string, any>;
type Handler = (req: NextRequest) => Promise<Response> | Response;

let clock = Date.parse('2026-12-20T08:00:00.000Z');
const stamp = () => new Date((clock += 1000)).toISOString();
const day = (kcal: number) => ({ date: '2026-12-19', dayType: 'workout', waterCups: 0, waterGoal: 12, meals: { m: { mealSlotId: 'm', items: [{ id: 'i', name: 'x', grams: 1, macros: { calories: kcal, protein: 0, carbs: 0, fat: 0 } }], updatedAt: '10:00' } } });
const trainee = (id: string, coach: string): Row => ({
  id, email: `${id}@r.test`, password: 'x', status: 'active', name: id, primary_coach_id: coach, shared_coach_ids: [],
  workout_template: {}, rest_template: {}, logs: { '2026-12-19': day(100), '2026-01-01': { ...day(50), date: '2026-01-01' } },
  session_version: 1, last_seen_at: null, updated_at: stamp(),
});
const db: Record<string, Row[]> = { trainees: [], coaches: [], trainee_groups: [], nutrition_templates: [] };
let wholeReads: string[] = [];
let failWhole = new Set<string>();

const server = http.createServer((req, res) => {
  const u = new URL(req.url || '/', 'http://x');
  const table = u.pathname.split('/').pop() || '';
  let rows = (db[table] || []).slice();
  for (const [k, v] of u.searchParams) {
    if (v.startsWith('eq.')) rows = rows.filter((r) => String(r[k]) === v.slice(3));
    else if (v.startsWith('in.(')) {
      const set = v.slice(4, -1).split(',').map((x) => x.replace(/"/g, ''));
      rows = rows.filter((r) => set.includes(String(r[k])));
    }
  }
  const send = (code: number, body: unknown) => {
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (req.method !== 'GET') return void req.resume().on('end', () => send(200, []));
  const select = u.searchParams.get('select') || '*';
  if (table === 'trainees' && select === '*') {
    if (rows.some((r) => failWhole.has(r.id))) return send(500, { code: '57014', message: 'statement timeout' });
    wholeReads.push(...rows.map((r) => r.id));
  }
  const cols = select.split(',').map((c) => c.trim());
  const out = select === '*' ? rows : rows.map((r) => Object.fromEntries(cols.map((c) => [c, r[c] ?? null])));
  if (String(req.headers.accept).includes('vnd.pgrst.object')) return out.length === 1 ? send(200, out[0]) : send(406, { code: 'PGRST116', message: 'no rows' });
  send(200, out);
});

let data: Record<string, Handler>;
let sd: typeof import('../syncDelta');
const cookies: Record<string, string> = {};
let n = 0;

async function get(who: string, manifest?: string, preview = '') {
  wholeReads = [];
  const headers: Record<string, string> = { cookie: cookies[who], 'x-real-ip': `192.0.8.${(n++ % 250) + 1}` };
  if (manifest !== undefined) headers[sd.SYNC_MANIFEST_HEADER] = manifest;
  const res = await data.GET(new NextRequest(`http://localhost/api/data?t=${n}${preview ? `&previewTraineeId=${preview}` : ''}`, { headers }));
  const text = await res.text();
  assert.equal(res.status, 200, text);
  return { json: JSON.parse(text) as Row, reads: wholeReads.slice().sort() };
}
const NOT_SHARED = new Set(['trainees', 'syncVersion', 'role', 'dbError', 'sectionHashes', 'rosterOldBefore', 'partial', 'changed', 'lastSeen']);
const sharedOf = (j: Row) => Object.fromEntries(Object.entries(j).filter(([k]) => !NOT_SHARED.has(k)));
type Held = { memo: import('../syncDelta').RosterMemo; trainees: Row[] };
/** One client poll: claims what it holds, rebuilds, and remembers. */
async function poll(who: string, held?: Held, preview = '') {
  const { json, reads } = await get(who, sd.encodeSyncManifest(sd.ROSTER_SCOPE, held ? sd.rosterClaimableHashes(held.memo) : {}), preview);
  let trainees = json.trainees;
  let shared = sharedOf(json);
  let hashes = json.sectionHashes;
  if (json.partial) {
    const r = sd.rebuildRosterFromPartial(json as never, held!.memo);
    assert.ok(r, 'rebuilt');
    ({ trainees, shared, sectionHashes: hashes } = r as never);
  }
  return { json, reads, trainees: trainees as Row[], memo: sd.rosterMemoFromAnswer(hashes, trainees, preview, shared, json.rosterOldBefore) };
}
const byId = (list: Row[]) => list.slice().sort((a, b) => a.id.localeCompare(b.id));
const write = (id: string, kcal: number) => {
  const r = db.trainees.find((t) => t.id === id)!;
  r.logs = { ...r.logs, '2026-12-19': day(kcal) };
  r.updated_at = stamp();
};

before(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  for (const k of ['SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) delete env[k];
  env.SUPABASE_URL = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  env.SUPABASE_SERVICE_ROLE_KEY = 'test-only';
  env.NODE_ENV = 'test';
  env.AUTH_SECRET = 'roster-rows-secret';
  env.COACH_EMAIL = 'admin@r.test';
  env.COACH_PASSWORD = 'Admin-Pass-1';
  data = (await import('../../app/api/data/route')) as unknown as Record<string, Handler>;
  sd = await import('../syncDelta');
  const auth = await import('../serverAuth');
  const cookie = (s: Row) => `spot_session_token=${auth.signSessionToken(s as never)}`;
  cookies.admin = cookie({ id: 'coach-admin', role: 'admin', name: 'A', email: 'admin@r.test', sessionVersion: 1 });
  cookies.c1 = cookie({ id: 'c1', role: 'coach', name: 'C1', email: 'c1@r.test', sessionVersion: 1 });
});
after(() => {
  server.closeAllConnections();
  server.close();
});
beforeEach(() => {
  failWhole = new Set();
  const coach = (id: string) => ({ id, name: id, email: `${id}@r.test`, status: 'active', session_version: 1, invite_code: id, updated_at: stamp() });
  db.coaches = [coach('coach-admin'), coach('c1'), coach('c2')];
  db.trainees = [trainee('t1', 'c1'), trainee('t2', 'c1'), trainee('t3', 'c1'), trainee('t4', 'c2')];
});

for (const [who, all] of [['c1', ['t1', 't2', 't3']], ['admin', ['t1', 't2', 't3', 't4']]] as const) {
  describe(`roster row loads: ${who}`, () => {
    it('first poll reads every row; after one write only that row; the result equals a fresh full answer', async () => {
      const first = await poll(who);
      assert.deepEqual(first.reads, [...all]);
      const idle = await poll(who, first);
      assert.deepEqual(idle.reads, []);
      assert.deepEqual(idle.json.changed, {});
      write('t2', 777);
      const next = await poll(who, idle);
      assert.deepEqual(next.reads, ['t2']);
      assert.deepEqual(Object.keys(next.json.changed), [`R:${sd.idHash('t2')}`]);
      const fresh = await get(who);
      assert.deepEqual(byId(next.trainees), byId(fresh.json.trainees));
      assert.equal(next.trainees.find((t) => t.id === 't2')!.logs['2026-12-19'].meals.m.items[0].macros.calories, 777);
    });

    it('preview: opening it reads one row, an idle poll or a write by another trainee does not read it again', async () => {
      const first = await poll(who);
      const open = await poll(who, first, 't1');
      assert.deepEqual(open.reads, ['t1']);
      write('t3', 300);
      const other = await poll(who, open, 't1');
      assert.deepEqual(other.reads, ['t3']);
      assert.ok(!Object.keys(other.json.sectionHashes).some((k) => k.startsWith('P:')));
      assert.deepEqual(byId(other.trainees), byId((await get(who, undefined, 't1')).json.trainees));
      write('t1', 111);
      const own = await poll(who, other, 't1');
      assert.deepEqual(own.reads, ['t1']);
      assert.ok(own.json.changed['P:2026-12-19'] && !own.json.changed['P:old'], 'older days are not sent again');
      assert.deepEqual(byId(own.trainees), byId((await get(who, undefined, 't1')).json.trainees));
      const closed = await poll(who, own);
      assert.deepEqual(closed.reads, ['t1']);
      assert.deepEqual(byId(closed.trainees), byId((await get(who)).json.trainees));
    });

    it('last seen moves without reading the row; a removed trainee disappears', async () => {
      const first = await poll(who);
      const seen = new Date().toISOString();
      db.trainees.find((t) => t.id === 't1')!.last_seen_at = seen;
      db.trainees = db.trainees.filter((t) => t.id !== 't3');
      const next = await poll(who, first);
      assert.deepEqual(next.reads, []);
      assert.equal(next.trainees.find((t) => t.id === 't1')!.lastSeenAt, seen);
      assert.ok(!next.trainees.some((t) => t.id === 't3'));
    });

    it('a row that cannot be read now: the client keeps the one it has, and asks again', async () => {
      const first = await poll(who);
      write('t2', 900);
      failWhole = new Set(['t2']);
      const bad = await poll(who, first);
      assert.equal(bad.json.syncVersion, null);
      assert.equal(bad.trainees.find((t) => t.id === 't2')!.logs['2026-12-19'].meals.m.items[0].macros.calories, 100);
      failWhole = new Set();
      const good = await poll(who, bad);
      assert.deepEqual(good.reads, ['t2']);
      assert.equal(typeof good.json.syncVersion, 'string');
      assert.equal(good.trainees.find((t) => t.id === 't2')!.logs['2026-12-19'].meals.m.items[0].macros.calories, 900);
    });
  });
}

it('a coach never gets another coach\'s trainee, also when claiming it; a trainee taken away disappears', async () => {
  const first = await poll('c1');
  const forged = await get('c1', sd.encodeSyncManifest(sd.ROSTER_SCOPE, { ...sd.rosterClaimableHashes(first.memo), [`R:${sd.idHash('t4')}`]: 'abcdefabcdef' }), 't4');
  assert.deepEqual(forged.reads, []);
  assert.ok(!JSON.stringify(forged.json).includes(sd.idHash('t4')));
  const t1 = db.trainees.find((t) => t.id === 't1')!;
  t1.primary_coach_id = 'c2';
  t1.updated_at = stamp();
  const next = await poll('c1', first);
  assert.ok(!next.trainees.some((t) => t.id === 't1'));
});
