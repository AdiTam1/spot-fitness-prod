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
const RECENT = new Date(Date.now() - 24 * 3600_000).toISOString().slice(0, 10);
const day = (kcal: number) => ({ date: RECENT, dayType: 'workout', waterCups: 0, waterGoal: 12, meals: { m: { mealSlotId: 'm', items: [{ id: 'i', name: 'x', grams: 1, macros: { calories: kcal, protein: 0, carbs: 0, fat: 0 } }], updatedAt: '10:00' } } });
const trainee = (id: string, coach: string): Row => ({
  id, email: `${id}@r.test`, password: 'x', status: 'active', name: id, primary_coach_id: coach, shared_coach_ids: [],
  workout_template: {}, rest_template: {}, logs: { [RECENT]: day(100), '2026-01-01': { ...day(50), date: '2026-01-01' } },
  session_version: 1, last_seen_at: null, updated_at: stamp(),
});
const db: Record<string, Row[]> = { trainees: [], coaches: [], trainee_groups: [], nutrition_templates: [] };
let wholeReads: string[] = [];
let windowReads: string[] = [];
let templateReads: string[] = [];
let failWhole = new Set<string>();
let rpcOn = true;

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
  if (table === 'get_trainees_roster_rows') {
    let raw = '';
    return void req.on('data', (c) => (raw += c)).on('end', () => {
      const { p_ids, p_from } = JSON.parse(raw);
      if (!rpcOn) return send(404, { code: 'PGRST202', message: 'no function' });
      const hit = db.trainees.filter((r) => p_ids.includes(r.id));
      if (hit.some((r) => failWhole.has(r.id))) return send(500, { code: '57014', message: 'statement timeout' });
      windowReads.push(...hit.map((r) => r.id));
      const chat = (d: any) => Object.values(d.meals || {}).some((m: any) => m.chat?.length || m.coachFeedback);
      send(200, hit.map((r) => ({ ...r, logs: Object.fromEntries(Object.entries(r.logs).filter(([k, d]) => k >= p_from || chat(d))) })));
    });
  }
  if (req.method !== 'GET') return void req.resume().on('end', () => send(200, []));
  const select = u.searchParams.get('select') || '*';
  if (table === 'trainees' && select === '*') {
    if (rows.some((r) => failWhole.has(r.id))) return send(500, { code: '57014', message: 'statement timeout' });
    wholeReads.push(...rows.map((r) => r.id));
  }
  if (table === 'nutrition_templates' && select === '*') templateReads.push(...rows.map((r) => r.id));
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
  windowReads = [];
  templateReads = [];
  const headers: Record<string, string> = { cookie: cookies[who], 'x-real-ip': `192.0.8.${(n++ % 250) + 1}` };
  if (manifest !== undefined) headers[sd.SYNC_MANIFEST_HEADER] = manifest;
  const res = await data.GET(new NextRequest(`http://localhost/api/data?t=${n}${preview ? `&previewTraineeId=${preview}` : ''}`, { headers }));
  const text = await res.text();
  assert.equal(res.status, 200, text);
  return { json: JSON.parse(text) as Row, reads: [...wholeReads, ...windowReads].sort(), whole: wholeReads.slice().sort(), templates: templateReads.slice().sort() };
}
const NOT_SHARED = new Set(['trainees', 'syncVersion', 'role', 'dbError', 'sectionHashes', 'rosterOldBefore', 'partial', 'changed', 'lastSeen', 'rosterLogsFrom']);
const sharedOf = (j: Row) => Object.fromEntries(Object.entries(j).filter(([k]) => !NOT_SHARED.has(k)));
type Held = { memo: import('../syncDelta').RosterMemo; trainees: Row[] };
/** One client poll: claims what it holds, rebuilds, and remembers. */
async function poll(who: string, held?: Held, preview = '') {
  const { json, reads, whole, templates } = await get(who, sd.encodeSyncManifest(sd.ROSTER_SCOPE, held ? sd.rosterClaimableHashes(held.memo) : {}), preview);
  let trainees = json.trainees;
  let shared = sharedOf(json);
  let hashes = json.sectionHashes;
  if (json.partial) {
    const r = sd.rebuildRosterFromPartial(json as never, held!.memo);
    assert.ok(r, 'rebuilt');
    ({ trainees, shared, sectionHashes: hashes } = r as never);
  }
  return { json, reads, whole, templates, trainees: trainees as Row[], memo: sd.rosterMemoFromAnswer(hashes, trainees, preview, shared, json.rosterOldBefore) };
}
const byId = (list: Row[]) => list.slice().sort((a, b) => a.id.localeCompare(b.id));
const write = (id: string, kcal: number) => {
  const r = db.trainees.find((t) => t.id === id)!;
  r.logs = { ...r.logs, [RECENT]: day(kcal) };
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
  rpcOn = true;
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
      const fresh = await get(who, sd.encodeSyncManifest(sd.ROSTER_SCOPE, {}));
      assert.deepEqual(byId(next.trainees), byId(fresh.json.trainees));
      assert.equal(next.trainees.find((t) => t.id === 't2')!.logs[RECENT].meals.m.items[0].macros.calories, 777);
    });

    it('preview: opening it reads one row, an idle poll or a write by another trainee does not read it again', async () => {
      const first = await poll(who);
      const open = await poll(who, first, 't1');
      assert.deepEqual(open.reads, ['t1']);
      write('t3', 300);
      const other = await poll(who, open, 't1');
      assert.deepEqual(other.reads, ['t3']);
      assert.ok(!Object.keys(other.json.sectionHashes).some((k) => k.startsWith('P:')));
      assert.deepEqual(byId(other.trainees), byId((await get(who, sd.encodeSyncManifest(sd.ROSTER_SCOPE, {}), 't1')).json.trainees));
      write('t1', 111);
      const own = await poll(who, other, 't1');
      assert.deepEqual(own.reads, ['t1']);
      assert.ok(own.json.changed[`P:${RECENT}`] && !own.json.changed['P:old'], 'older days are not sent again');
      assert.deepEqual(byId(own.trainees), byId((await get(who, sd.encodeSyncManifest(sd.ROSTER_SCOPE, {}), 't1')).json.trainees));
      const closed = await poll(who, own);
      assert.deepEqual(closed.reads, ['t1']);
      assert.deepEqual(byId(closed.trainees), byId((await get(who, sd.encodeSyncManifest(sd.ROSTER_SCOPE, {}))).json.trainees));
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
      assert.equal(bad.trainees.find((t) => t.id === 't2')!.logs[RECENT].meals.m.items[0].macros.calories, 100);
      failWhole = new Set();
      const good = await poll(who, bad);
      assert.deepEqual(good.reads, ['t2']);
      assert.equal(typeof good.json.syncVersion, 'string');
      assert.equal(good.trainees.find((t) => t.id === 't2')!.logs[RECENT].meals.m.items[0].macros.calories, 900);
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

describe('roster entries hold recent days', () => {
  const chatDay = () => {
    const d = day(70) as Row;
    d.meals.m.chat = [{ id: 'c', senderId: 't1', senderName: 't1', senderRole: 'trainee', text: 'שאלה', createdAt: '2026-02-01T10:00:00.000Z' }];
    return d;
  };
  for (const on of [true, false]) {
    it(`old days stay out, old conversations stay in, the opened trainee is whole (database function ${on ? 'present' : 'missing'})`, async () => {
      rpcOn = on;
      db.trainees.find((t) => t.id === 't1')!.logs['2026-02-01'] = chatDay();
      const list = await poll('c1');
      const of = (r: { trainees: Row[] }, id: string) => Object.keys(r.trainees.find((t) => t.id === id)!.logs).sort();
      assert.deepEqual(of(list, 't1'), ['2026-02-01', RECENT]);
      assert.equal(list.trainees.find((t) => t.id === 't1')!.logs['2026-02-01'].meals.m.chatSummary.unreadForCoach, 1);
      assert.deepEqual(of(list, 't2'), [RECENT]);
      if (on) assert.deepEqual(list.whole, [], 'no whole row is read for the list');
      const open = await poll('c1', list, 't2');
      assert.deepEqual(open.whole, ['t2']);
      assert.deepEqual(of(open, 't2'), ['2026-01-01', RECENT]);
    });
  }

  it('templates are read again only when changed; a removed one disappears', async () => {
    const tpl = (id: string) => ({ id, name: id, description: '', day_type: 'workout', tolerance_percent: 10, owner_coach_id: 'coach-admin', meals: [], updated_at: stamp() });
    db.nutrition_templates = [tpl('a'), tpl('b')];
    const first = await poll('c1');
    assert.deepEqual(first.templates, ['a', 'b']);
    write('t2', 1);
    assert.deepEqual((await poll('c1', first)).templates, []);
    Object.assign(db.nutrition_templates[0], { name: 'renamed', updated_at: stamp() });
    db.nutrition_templates.pop();
    const next = await poll('c1', first);
    assert.deepEqual(next.templates, ['a']);
    assert.deepEqual(next.json.changed['@templates'].map((t: Row) => t.name), ['renamed']);
    db.nutrition_templates = [];
  });

  it('an answer asked for before the trainee was opened does not drop the older days already loaded', async () => {
    const { keepOlderLogs } = await import('../traineeSanitize');
    const t = (logs: Row) => ({ id: 't', logs }) as never;
    const kept = keepOlderLogs(t({ [RECENT]: { n: 2 } }), t({ '2026-01-01': { n: 1 }, [RECENT]: { n: 1 } }), RECENT);
    assert.deepEqual(kept.logs, { '2026-01-01': { n: 1 }, [RECENT]: { n: 2 } });
  });
});
