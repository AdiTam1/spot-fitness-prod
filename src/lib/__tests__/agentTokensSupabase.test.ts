/**
 * Personal agent tokens against a real Postgres through PostgREST (the production path).
 * Skipped unless SPOT_TEST_SUPABASE_URL / SPOT_TEST_SERVICE_KEY / SPOT_TEST_ANON_KEY are set (loopback only).
 * Verifies what the in-process tests cannot: the JSON-path "light" auth select, persistence of the hash in
 * logs.__profile_meta, that app writes do not wipe tokens, and revocation through the real CAS store.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { NextRequest } from 'next/server';

const URL_ = process.env.SPOT_TEST_SUPABASE_URL || '';
const SERVICE = process.env.SPOT_TEST_SERVICE_KEY || '';
const ANON = process.env.SPOT_TEST_ANON_KEY || '';
const enabled = Boolean(URL_ && SERVICE && ANON);
const opts = { skip: enabled ? false : 'SPOT_TEST_SUPABASE_URL / _SERVICE_KEY / _ANON_KEY not set' };

type Handler = (req: NextRequest) => Promise<Response> | Response;
let session: Record<string, Handler>;
let data: Record<string, Handler>;
let mcp: Record<string, Handler>;
let mgmt: Record<string, Handler>;
let supa: typeof import('../supabase');
let lib: typeof import('../agentTokens');
let n = 0;
let cookie = '';
let traineeId = '';
const RUN = crypto.randomBytes(3).toString('hex');
const OCT = [parseInt(RUN.slice(0, 2), 16), parseInt(RUN.slice(2, 4), 16)];
const EMAIL = `agent-${RUN}@it.test`;
const PASSWORD = 'Passw0rd-1234';

const rest = (path: string, init: RequestInit = {}) =>
  fetch(`${URL_}/rest/v1/${path}`, {
    ...init,
    headers: { apikey: SERVICE, Authorization: `Bearer ${SERVICE}`, 'content-type': 'application/json', ...(init.headers || {}) },
  });
function mk(url: string, method: string, cookieHdr?: string, body?: unknown, extra: Record<string, string> = {}) {
  const headers: Record<string, string> = { 'x-real-ip': `10.${OCT[0]}.${OCT[1]}.${(n++ % 250) + 1}`, ...extra };
  if (cookieHdr) headers.cookie = cookieHdr;
  if (body !== undefined) headers['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, { method, headers, body: body !== undefined ? JSON.stringify(body) : undefined });
}
const cookieOf = (res: Response) => res.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))?.split(';')[0] || '';
const login = async (email: string, password: string) => cookieOf(await session.POST(mk('/api/auth/session', 'POST', undefined, { action: 'login', email, password })));
const post = (body: unknown) => mgmt.POST(mk('/api/agent-tokens', 'POST', cookie, body));
const create = (name = 'Claude') => post({ action: 'create', name, preset: 'water_only', password: PASSWORD, acknowledgedNoPaste: true, promptSentToAgent: true });
let rid = 0;
const rpc = (method: string, params: unknown, token: string) =>
  mcp.POST(mk('/api/mcp', 'POST', undefined, { jsonrpc: '2.0', id: ++rid, method, params }, { accept: 'application/json, text/event-stream', authorization: `Bearer ${token}` }));
const row = async () => (await (await rest(`trainees?id=eq.${traineeId}&select=*`)).json())[0];

before(async () => {
  if (!enabled) return;
  assert.ok(['127.0.0.1', 'localhost', '::1'].includes(new globalThis.URL(URL_).hostname), 'refusing non-loopback SUPABASE URL');
  const env = process.env as Record<string, string | undefined>;
  env.SUPABASE_URL = URL_;
  env.SUPABASE_SERVICE_ROLE_KEY = SERVICE;
  delete env.SUPABASE_ANON_KEY;
  delete env.NEXT_PUBLIC_SUPABASE_URL;
  delete env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  env.NODE_ENV = 'test';
  env.AUTH_SECRET = 'agent-supabase-it-secret';
  env.COACH_EMAIL = `admin-${RUN}@it.test`;
  env.COACH_PASSWORD = 'Admin-Pass-1';
  env.COACH_INVITE_CODE = 'it-invite';
  env.MCP_AGENT_TOKENS_ENABLED = 'true';
  delete env.MCP_POC_TOKEN;
  supa = await import('../supabase');
  lib = await import('../agentTokens');
  session = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  data = (await import('../../app/api/data/route')) as unknown as Record<string, Handler>;
  mcp = (await import('../../app/api/mcp/route')) as unknown as Record<string, Handler>;
  mgmt = (await import('../../app/api/agent-tokens/route')) as unknown as Record<string, Handler>;
  assert.equal(supa.isSupabaseConfigured, true);
  const res = await session.POST(mk('/api/auth/session', 'POST', undefined, { action: 'register', name: 'Agent IT', email: EMAIL, password: PASSWORD, inviteCode: 'it-invite' }));
  assert.equal(res.status, 200);
  cookie = cookieOf(res);
  traineeId = (await res.json()).user.id;
});
after(async () => {
  if (!enabled) return;
  await rest(`trainees?email=like.*-${RUN}@it.test`, { method: 'DELETE' });
});

describe('agent tokens on real Postgres', opts, () => {
  it('the light auth select works through PostgREST and does not carry the logs blob', async () => {
    // Give the row a non-trivial logs payload so the size difference is visible.
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(new Date());
    const w = await data.POST(mk('/api/data', 'POST', cookie, { action: 'patch-day-metrics', date, patch: { waterCups: 3 } }));
    assert.equal(w.status, 200);
    const light = await supa.loadTraineeAgentAuthFromSupabase(traineeId);
    assert.equal(light.kind, 'ok');
    if (light.kind === 'ok') {
      assert.equal(light.trainee?.id, traineeId);
      assert.equal(light.trainee?.status, 'active');
      assert.ok((light.trainee?.sessionVersion || 0) >= 1);
      assert.deepEqual(light.trainee?.agentTokens, []);
      assert.equal(light.trainee?.agentAccessDisabled, false);
    }
    const missing = await supa.loadTraineeAgentAuthFromSupabase('trainee-does-not-exist');
    assert.deepEqual(missing, { kind: 'ok', trainee: null });
    const lightBody = await (await rest(`trainees?id=eq.${traineeId}&select=id,status,session_version,tokens:logs->__profile_meta->agentTokens,off:logs->__profile_meta->agentAccessDisabled,metaSv:logs->__profile_meta->sessionVersion`)).text();
    const fullBody = await (await rest(`trainees?id=eq.${traineeId}&select=*`)).text();
    assert.ok(lightBody.length < 400, `light response is ${lightBody.length} bytes`);
    assert.ok(fullBody.length > lightBody.length * 3, `full ${fullBody.length} vs light ${lightBody.length}`);
  });

  it('create -> stored as a hash in __profile_meta (never the secret) -> works on /api/mcp', async () => {
    const res = await create('Claude');
    assert.equal(res.status, 201);
    const { token } = await res.json();
    const secret = token.split('.')[1];
    const r = await row();
    const raw = JSON.stringify(r);
    assert.ok(!raw.includes(secret), 'the secret must not be stored');
    const meta = r.logs.__profile_meta;
    assert.equal(meta.agentTokens.length, 1);
    assert.equal(meta.agentTokens[0].hash, lib.hashSecret(secret));
    assert.equal(meta.agentTokens[0].sv, Math.max(1, Number(r.session_version) || 1, Number(meta.sessionVersion) || 1));
    const tools = await rpc('tools/list', {}, token);
    assert.equal(tools.status, 200);
    const call = await rpc('tools/call', { name: 'log_water', arguments: { amount_ml: 250, idempotency_key: `it-${RUN}-0001` } }, token);
    assert.equal(call.status, 200);
    assert.notEqual((await call.json()).result.isError, true);
    const after = (await row()).logs.__profile_meta.agentTokens[0];
    assert.ok(after.lastUsedAt, 'lastUsedAt persisted by the same write');
    (globalThis as Record<string, unknown>).__itToken = token;
  });

  it('an app write (patch-day-metrics) does not wipe or resurrect tokens, and the token keeps working', async () => {
    const token = (globalThis as Record<string, unknown>).__itToken as string;
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(new Date());
    for (let i = 0; i < 3; i++) {
      const w = await data.POST(mk('/api/data', 'POST', cookie, { action: 'patch-day-metrics', date, patch: { waterCups: 4 + i } }));
      assert.equal(w.status, 200);
    }
    assert.equal((await row()).logs.__profile_meta.agentTokens.length, 1);
    assert.equal((await rpc('tools/list', {}, token)).status, 200);
    // and the list the UI sees does not leak hashes
    const listed = await (await mgmt.GET(mk('/api/agent-tokens', 'GET', cookie))).json();
    assert.equal(listed.tokens.length, 1);
    assert.ok(!('hash' in listed.tokens[0]));
  });

  it('concurrent MCP writes and an app write all land (CAS) and the token survives', async () => {
    const token = (globalThis as Record<string, unknown>).__itToken as string;
    const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(new Date());
    const before = Number((await row()).logs[date]?.waterCups || 0);
    const calls = [0, 1, 2, 3].map((i) =>
      rpc('tools/call', { name: 'log_water', arguments: { amount_ml: 250, idempotency_key: `it-${RUN}-par-${i}` } }, token)
    );
    const app = data.POST(mk('/api/data', 'POST', cookie, { action: 'patch-day-metrics', date, patch: { weightKg: 71 } }));
    const results = await Promise.all([...calls, app]);
    for (const r of results) assert.equal(r.status, 200);
    const afterCups = Number((await row()).logs[date]?.waterCups || 0);
    assert.equal(afterCups, before + 4, `expected ${before}+4 cups, got ${afterCups}`);
    assert.equal((await row()).logs.__profile_meta.agentTokens.length, 1);
  });

  it('revocation, master switch, and an admin credential reset all take effect through the real store', async () => {
    const token = (globalThis as Record<string, unknown>).__itToken as string;
    assert.equal((await post({ action: 'set-access', disabled: true })).status, 200);
    assert.equal((await rpc('tools/list', {}, token)).status, 401);
    assert.equal((await post({ action: 'set-access', disabled: false })).status, 200);
    assert.equal((await rpc('tools/list', {}, token)).status, 200);

    const adminCookie = await login(`admin-${RUN}@it.test`, 'Admin-Pass-1');
    const reset = await data.POST(mk('/api/data', 'POST', adminCookie, { action: 'coach-update-credentials', traineeId, password: PASSWORD }));
    assert.equal(reset.status, 200);
    assert.equal((await rpc('tools/list', {}, token)).status, 401, 'credential reset must kill the token');
    cookie = await login(EMAIL, PASSWORD);

    const fresh = await (await create('After')).json();
    assert.equal((await rpc('tools/list', {}, fresh.token)).status, 200);
    const id = (await (await mgmt.GET(mk('/api/agent-tokens', 'GET', cookie))).json()).tokens.find((t: { active: boolean }) => t.active).id;
    assert.equal((await post({ action: 'revoke', id })).status, 200);
    assert.equal((await rpc('tools/list', {}, fresh.token)).status, 401);
    const stored = (await row()).logs.__profile_meta.agentTokens.find((t: { id: string }) => t.id === id);
    assert.equal(stored.hash, '', 'revoked tombstone keeps no hash');
    assert.ok(stored.revokedAt);
  });
});
