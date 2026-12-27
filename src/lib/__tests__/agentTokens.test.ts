/**
 * Personal agent tokens (MCP stage 1): management route + authentication on /api/mcp, in-process against the local store.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-agent-it-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'agent-test-secret';
env.COACH_EMAIL = 'admin@agent.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'agent-invite';
delete env.MCP_POC_TOKEN;
delete env.MCP_POC_TRAINEE_ID;
delete env.MCP_AGENT_TOKENS_ENABLED;

type Handler = (req: NextRequest) => Promise<Response> | Response;
let mcp: Record<string, Handler>;
let mgmt: Record<string, Handler>;
let data: Record<string, Handler>;
let lib: typeof import('../agentTokens');
let water: typeof import('../mcpWater');
let n = 0;
let cookie = '';
let traineeId = '';
const PASSWORD = 'M-Pass-12345';
const EMAIL = 'a@agent.test';

function mk(url: string, method: string, headers: Record<string, string>, body?: unknown) {
  const h: Record<string, string> = { 'x-real-ip': `203.0.113.${(n++ % 250) + 1}`, ...headers };
  if (body !== undefined) h['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
}
const post = (body: unknown, c: string | null = cookie) =>
  mgmt.POST(mk('/api/agent-tokens', 'POST', c ? { cookie: c } : {}, body));
const create = (extra: Record<string, unknown> = {}) =>
  post({ action: 'create', name: 'Claude', preset: 'water_only', password: PASSWORD, acknowledgedNoPaste: true, promptSentToAgent: true, ...extra });
let rpcId = 0;
const rpc = (method: string, params: unknown, token: string | null, ip?: string) =>
  mcp.POST(
    mk('/api/mcp', 'POST', {
      accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(ip ? { 'x-real-ip': ip } : {}),
    }, { jsonrpc: '2.0', id: ++rpcId, method, params })
  );
const water250 = (token: string, key: string) =>
  rpc('tools/call', { name: 'log_water', arguments: { amount_ml: 250, idempotency_key: key } }, token);
const list = async () => (await (await mgmt.GET(mk('/api/agent-tokens', 'GET', { cookie }))).json());

before(async () => {
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  mcp = (await import('../../app/api/mcp/route')) as unknown as Record<string, Handler>;
  mgmt = (await import('../../app/api/agent-tokens/route')) as unknown as Record<string, Handler>;
  data = (await import('../../app/api/data/route')) as unknown as Record<string, Handler>;
  lib = await import('../agentTokens');
  water = await import('../mcpWater');
  const res = await sess.POST(
    mk('/api/auth/session', 'POST', {}, { action: 'register', name: 'Agent Trainee', email: EMAIL, password: PASSWORD, inviteCode: 'agent-invite' })
  );
  traineeId = (await res.json()).user.id;
  cookie = res.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
});
after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('agent tokens: kill switch', () => {
  it('everything answers 404 while MCP_AGENT_TOKENS_ENABLED is not "true"', async () => {
    assert.equal((await mgmt.GET(mk('/api/agent-tokens', 'GET', { cookie }))).status, 404);
    assert.equal((await create()).status, 404);
    assert.equal((await rpc('tools/list', {}, 'spot_pat_x.y')).status, 404);
    env.MCP_AGENT_TOKENS_ENABLED = 'true';
  });
});

describe('agent tokens: creation', () => {
  it('needs a session, the acknowledgement, a preset, and the account password', async () => {
    assert.equal((await post({ action: 'create' }, null)).status, 401);
    assert.equal((await create({ acknowledgedNoPaste: false })).status, 400);
    const noPrompt = await create({ promptSentToAgent: false });
    assert.equal(noPrompt.status, 400);
    assert.equal((await noPrompt.json()).code, 'PROMPT_ACK_REQUIRED');
    assert.equal((await create({ promptSentToAgent: undefined })).status, 400, 'a missing declaration is refused too');
    assert.equal((await create({ preset: 'everything' })).status, 400);
    assert.equal((await create({ preset: 'constructor' })).status, 400, 'prototype keys are not presets');
    assert.equal((await create({ preset: '__proto__' })).status, 400);
    const wrong = await create({ password: 'wrong-password' });
    assert.equal(wrong.status, 403);
    assert.equal((await wrong.json()).code, 'BAD_PASSWORD');
    assert.equal((await create({ name: '   ' })).status, 400);
    assert.deepEqual((await list()).tokens, []);
  });

  it('returns the raw token once; the list and the client payload never contain secrets or hashes', async () => {
    const res = await create({ name: 'Claude' });
    assert.equal(res.status, 201);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const body = await res.json();
    assert.match(body.token, /^spot_pat_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
    assert.ok(!body.connectionPrompt.includes(body.token), 'the prompt must never contain the token');
    assert.match(body.connectionPrompt, /NEVER ask me to paste the token/);
    const listed = await list();
    assert.equal(listed.tokens.length, 1);
    assert.ok(!JSON.stringify(listed).includes(body.token.split('.')[1]));
    assert.ok(!('hash' in listed.tokens[0]));
    const dataRes = await data.GET(mk('/api/data?fullHistory=1', 'GET', { cookie }));
    const payload = JSON.stringify(await dataRes.json());
    assert.ok(!payload.includes('agentTokens'), '/api/data must not expose agentTokens');
    await post({ action: 'revoke-all' });
  });

  it('strips direction-control characters from names and caps their length', () => {
    assert.equal(lib.sanitizeAgentName('‮evil‏<b>x'), 'evilbx');
    assert.equal(lib.sanitizeAgentName('a'.repeat(100)).length, 40);
  });

  it('caps active tokens at 5, and a revoked slot can be reused', async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i++) ids.push((await (await create({ name: `a${i}` })).json()).id);
    const sixth = await create({ name: 'a6' });
    assert.equal(sixth.status, 409);
    assert.equal((await post({ action: 'revoke', id: ids[0] })).status, 200);
    assert.equal((await create({ name: 'a7' })).status, 201);
    await post({ action: 'revoke-all' });
  });
});

describe('agent tokens: authentication on /api/mcp', () => {
  it('a live token lists only log_water, writes water, and records lastUsedAt', async () => {
    const { token, id } = await (await create({ name: 'Instinct' })).json();
    const tools = (await (await rpc('tools/list', {}, token)).json()).result.tools as { name: string }[];
    assert.deepEqual(tools.map((t) => t.name), ['log_water']);
    const res = await water250(token, 'agent-drink-0001');
    assert.equal(res.status, 200);
    assert.notEqual((await res.json()).result.isError, true);
    const entry = (await list()).tokens.find((t: { id: string }) => t.id === id);
    assert.ok(entry.lastUsedAt, 'lastUsedAt is recorded');
    await post({ action: 'revoke', id });
  });

  it('rejects malformed, unknown-trainee and wrong-secret tokens with 401', async () => {
    const { token } = await (await create({ name: 'T' })).json();
    const [prefix, secret] = token.split('.');
    const wrongSecret = `${prefix}.${secret.slice(0, -1)}${secret.endsWith('A') ? 'B' : 'A'}`;
    const unknownTrainee = `spot_pat_${Buffer.from('ghost-id').toString('base64url')}.${secret}`;
    for (const bad of ['spot_pat_', 'spot_pat_x.y', wrongSecret, unknownTrainee]) {
      assert.equal((await rpc('tools/list', {}, bad)).status, 401, bad);
    }
    assert.equal((await rpc('tools/list', {}, token)).status, 200);
    await post({ action: 'revoke-all' });
  });

  it('revoking one token is immediate and leaves the others working', async () => {
    const a = await (await create({ name: 'A' })).json();
    const b = await (await create({ name: 'B' })).json();
    assert.equal((await rpc('tools/list', {}, a.token)).status, 200);
    assert.equal((await post({ action: 'revoke', id: a.id })).status, 200);
    assert.equal((await rpc('tools/list', {}, a.token)).status, 401);
    assert.equal((await rpc('tools/list', {}, b.token)).status, 200);
    assert.equal((await post({ action: 'revoke', id: a.id })).status, 404, 'already revoked');
    await post({ action: 'revoke-all' });
  });

  it('a revoke that lands after authentication still blocks the write (re-checked inside the CAS)', async () => {
    const { token, id } = await (await create({ name: 'Race' })).json();
    const parsed = lib.parseAgentToken(token)!;
    const hash = lib.hashSecret(parsed.secret);
    await post({ action: 'revoke', id });
    const res = await water.logWaterForTrainee(traineeId, 250, 'race-key-0001', { agentToken: { id, hash } });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.code, 'REVOKED');
  });

  it('the master switch disconnects every agent at once and can be turned back on', async () => {
    const { token } = await (await create({ name: 'Switch' })).json();
    assert.equal((await rpc('tools/list', {}, token)).status, 200);
    assert.equal((await post({ action: 'set-access', disabled: true })).status, 200);
    assert.equal((await rpc('tools/list', {}, token)).status, 401);
    assert.equal((await list()).accessDisabled, true);
    await post({ action: 'set-access', disabled: false });
    assert.equal((await rpc('tools/list', {}, token)).status, 200);
    const all = await post({ action: 'revoke-all' });
    assert.ok((await all.json()).revoked >= 1);
    assert.equal((await rpc('tools/list', {}, token)).status, 401);
  });

  it('expired tokens are refused', () => {
    const secret = 'S'.repeat(43);
    const t = {
      status: 'active' as const,
      sessionVersion: 1,
      agentTokens: [{ id: 'x', name: 'x', hash: lib.hashSecret(secret), scopes: ['water:write' as const], preset: 'water_only' as const, sv: 1, createdAt: '2026-01-01T00:00:00Z', expiresAt: '2026-02-01T00:00:00Z' }],
    };
    assert.ok(lib.findLiveAgentToken(t, secret, Date.parse('2026-01-15T00:00:00Z')));
    assert.equal(lib.findLiveAgentToken(t, secret, Date.parse('2026-03-01T00:00:00Z')), null);
  });

  it('requests without any credential are plain 401s and never lock an IP out; wrong credentials still do', async () => {
    const ip = '192.0.2.77';
    for (let i = 0; i < 25; i++) assert.equal((await rpc('tools/list', {}, null, ip)).status, 401);
    const { token } = await (await create({ name: 'Shared IP' })).json();
    assert.equal((await rpc('tools/list', {}, token, ip)).status, 200, 'discovery traffic must not lock out a real client');
    const bad = 'spot_pat_x.y';
    const codes: number[] = [];
    for (let i = 0; i < 14; i++) codes.push((await rpc('tools/list', {}, bad, '192.0.2.78')).status);
    assert.ok(codes.includes(429), 'repeated wrong credentials are throttled');
    await post({ action: 'revoke-all' });
  });

  it('the stage 0 static token keeps working next to personal tokens', async () => {
    const STATIC = 'mcp-poc-token-0123456789abcdef0123456789abcdef';
    env.MCP_POC_TOKEN = STATIC;
    env.MCP_POC_TRAINEE_ID = traineeId;
    env.MCP_POC_SESSION_VERSION = '1';
    assert.equal((await rpc('tools/list', {}, STATIC)).status, 200);
    delete env.MCP_POC_TOKEN;
  });
});

describe('agent tokens: revocation when the account credentials change', () => {
  let sess: Record<string, Handler>;
  const adminPost = (cookieHdr: string, body: unknown) => data.POST(mk('/api/data', 'POST', { cookie: cookieHdr }, body));
  const loginCookie = async (email: string, password: string) => {
    const res = await sess.POST(mk('/api/auth/session', 'POST', {}, { action: 'login', email, password }));
    assert.equal(res.status, 200);
    return res.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
  };
  before(async () => {
    sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  });

  it('a coach/admin password reset always disconnects the trainee\'s agents', async () => {
    const { token } = await (await create({ name: 'BeforeReset' })).json();
    assert.equal((await rpc('tools/list', {}, token)).status, 200);
    const adminCookie = await loginCookie('admin@agent.test', 'Admin-Pass-1');
    const res = await adminPost(adminCookie, { action: 'coach-update-credentials', traineeId, password: PASSWORD });
    assert.equal(res.status, 200);
    assert.equal((await rpc('tools/list', {}, token)).status, 401, 'token must die when the password was reset');
    cookie = await loginCookie(EMAIL, PASSWORD); // the trainee\'s own session was bumped too
    assert.equal((await rpc('tools/list', {}, token)).status, 401, 'logging in again does not resurrect it');
    const listedAfter = (await list()).tokens.filter((t: { revokedAt?: string }) => !t.revokedAt);
    assert.equal(listedAfter.some((t: { name: string }) => t.name === 'BeforeReset'), false, 'a token killed by the reset must not be listed as connected');
    assert.equal((await create({ name: 'AfterReset' })).status, 201, 'new tokens work after the reset');
    assert.deepEqual(
      (await list()).tokens.filter((t: { revokedAt?: string }) => !t.revokedAt).map((t: { name: string }) => t.name),
      ['AfterReset']
    );
    await post({ action: 'revoke-all' });
  });

  it('force-logout of the trainee also disconnects the agents', async () => {
    const { token } = await (await create({ name: 'BeforeLogout' })).json();
    assert.equal((await rpc('tools/list', {}, token)).status, 200);
    const adminCookie = await loginCookie('admin@agent.test', 'Admin-Pass-1');
    assert.equal((await adminPost(adminCookie, { action: 'force-logout-trainee', traineeId })).status, 200);
    assert.equal((await rpc('tools/list', {}, token)).status, 401);
    cookie = await loginCookie(EMAIL, PASSWORD);
  });

  it('a write already past authentication is refused when the version moved (re-checked in the CAS)', async () => {
    const { token, id } = await (await create({ name: 'RaceSv' })).json();
    const hash = lib.hashSecret(lib.parseAgentToken(token)!.secret);
    const adminCookie = await loginCookie('admin@agent.test', 'Admin-Pass-1');
    await adminPost(adminCookie, { action: 'force-logout-trainee', traineeId });
    const res = await water.logWaterForTrainee(traineeId, 250, 'race-sv-key-01', { agentToken: { id, hash } });
    assert.equal(res.ok, false);
    if (!res.ok) assert.equal(res.code, 'REVOKED');
    cookie = await loginCookie(EMAIL, PASSWORD);
  });
});

describe('agent connection prompt', () => {
  it('exists in Hebrew and English, never contains a token, and sets no reply language', async () => {
    const { buildAgentConnectionPrompt, isAgentPromptLang } = await import('../agentPrompt');
    const url = 'https://example.test/api/mcp';
    const he = buildAgentConnectionPrompt(url, 'he');
    const en = buildAgentConnectionPrompt(url, 'en');
    for (const p of [he, en]) {
      assert.ok(p.includes(url));
      assert.ok(!/spot_pat_[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{20,}/.test(p), 'the prompt must never contain a token');
      assert.ok(p.includes('log_water'));
      assert.ok(p.includes('idempotency_key'));
    }
    assert.match(he, /אל תבקש ממני להדביק את הטוקן בצ׳אט/);
    assert.doesNotMatch(he, /דבר איתי תמיד בעברית|בעברית/);
    assert.match(en, /NEVER ask me to paste the token/);
    assert.doesNotMatch(en, /in Hebrew|Hebrew \(/);
    assert.ok(he.includes('https://example.test/llms.txt') && en.includes('https://example.test/llms.txt'), 'links the full guide');
    assert.match(he, /כספת|שדה המיועד לסודות/);
    assert.match(he, /חיבור סוכנים/);
    assert.match(en, /vault \/ secret/);
    assert.match(en, /Never in the conversation/);
    assert.match(he, /לעולם אל תרשום מים על מספר חשוף/);
    assert.match(en, /NEVER log water for a bare number/);
    assert.match(he, /מים בלבד/);
    assert.match(en, /water ONLY/);
    assert.notEqual(he, en);
    assert.equal(buildAgentConnectionPrompt(url), en, 'English is the default');
    assert.equal(isAgentPromptLang('he') && isAgentPromptLang('en'), true);
    assert.equal(isAgentPromptLang('fr'), false);
  });

  it('the create endpoint returns the prompt in the requested language and falls back to English', async () => {
    const he = await (await create({ name: 'He', lang: 'he' })).json();
    assert.match(he.connectionPrompt, /חיבור סוכנים/);
    const bad = await (await create({ name: 'Bad', lang: 'fr' })).json();
    assert.match(bad.connectionPrompt, /NEVER ask me to paste the token/);
    await post({ action: 'revoke-all' });
  });
});

describe('agent tokens: audit, audience and bloat', () => {
  it('audit metadata keys survive telemetry redaction (a key containing "token" would be masked)', async () => {
    const { sanitizeTelemetryMetadata } = await import('../telemetry/redact');
    const out = sanitizeTelemetryMetadata({ agentId: 'abc123', agentName: 'Claude' });
    assert.equal(out.agentId, 'abc123');
    assert.equal(out.agentName, 'Claude');
    assert.equal(sanitizeTelemetryMetadata({ agentTokenId: 'abc123' }).agentTokenId, '[REDACTED]', 'documents why the key is not named *token*');
  });

  it('a personal token authenticates nothing but /api/mcp (no audience confusion with the app API)', async () => {
    const { token } = await (await create({ name: 'Audience' })).json();
    const viaData = await data.GET(mk('/api/data?fullHistory=1', 'GET', { authorization: `Bearer ${token}` }));
    assert.equal(viaData.status, 401);
    const viaMgmt = await mgmt.GET(mk('/api/agent-tokens', 'GET', { authorization: `Bearer ${token}` }));
    assert.equal(viaMgmt.status, 401, 'an agent token cannot list or create tokens (no privilege escalation)');
    const viaCreate = await mgmt.POST(mk('/api/agent-tokens', 'POST', { authorization: `Bearer ${token}` }, { action: 'revoke-all' }));
    assert.equal(viaCreate.status, 401);
    await post({ action: 'revoke-all' });
  });

  it('create/revoke loops cannot grow the stored list without bound', async () => {
    for (let i = 0; i < 12; i++) {
      const r = await create({ name: `loop${i}` });
      assert.equal(r.status, 201);
      await post({ action: 'revoke', id: (await r.json()).id });
    }
    const { getSingleTraineeFromServer } = await import('../serverStore');
    const t = await getSingleTraineeFromServer(traineeId);
    assert.ok((t!.agentTokens || []).length <= 5 + 1, `stored ${(t!.agentTokens || []).length}`);
  });
});

describe('agent tokens: password guessing on the creation form', () => {
  it('locks creation after 5 wrong passwords, even for the correct one (runs last: it locks the user)', async () => {
    const codes: number[] = [];
    for (let i = 0; i < 6; i++) codes.push((await create({ password: `guess-${i}-xxxxxx` })).status);
    assert.ok(codes.includes(403) && codes.includes(429), `got ${codes}`);
    assert.equal(codes.indexOf(429) <= 5, true, 'locked within 5 wrong attempts (earlier tests already spent some)');
    assert.equal((await create()).status, 429, 'the correct password is refused while locked');
  });
});

describe('agent connection prompt matches the tools of each connection', () => {
  it('every tool a prompt names exists on that connection, and every tool on it is named (both languages)', async () => {
    const { buildAgentConnectionPrompt } = await import('../agentPrompt');
    const { createMcpServer } = await import('../mcpServer');
    const { AGENT_PRESETS: AGENT_TOKEN_PRESETS } = await import('../agentTokens');
    const toolsOf = (scopes: readonly string[]) =>
      Object.keys((createMcpServer('t', { scopes }) as unknown as { _registeredTools: Record<string, unknown> })._registeredTools).sort();
    const all = toolsOf(AGENT_TOKEN_PRESETS.full_access.scopes);
    for (const preset of ['water_only', 'diary_read', 'food_diary', 'full_access'] as const) {
      const registered = toolsOf(AGENT_TOKEN_PRESETS[preset].scopes);
      for (const lang of ['he', 'en'] as const) {
        const prompt = buildAgentConnectionPrompt('https://example.test/api/mcp', lang, preset);
        const named = all.filter((t) => new RegExp(`\\b${t}\\b`).test(prompt));
        assert.deepEqual(named.filter((t) => !registered.includes(t)), [], `${preset}/${lang}: names tools this connection does not have`);
        assert.deepEqual(registered.filter((t) => !named.includes(t)), [], `${preset}/${lang}: never names these tools`);
      }
    }
  });
});

describe('agent connection prompt: short, and asks only when the request is unclear', () => {
  it('stays within its length budget and only offers SPOT AI where the connection has it', async () => {
    const { buildAgentConnectionPrompt } = await import('../agentPrompt');
    for (const lang of ['he', 'en'] as const) {
      const full = buildAgentConnectionPrompt('https://example.test/api/mcp', lang, 'full_access');
      // Details belong in the tool descriptions; a long pasted prompt is followed worse.
      assert.ok(full.length < (lang === 'he' ? 6700 : 8100), `${lang} full_access prompt is ${full.length} chars`);
      for (const preset of ['diary_read', 'food_diary'] as const) {
        const p = buildAgentConnectionPrompt('https://example.test/api/mcp', lang, preset);
        assert.doesNotMatch(p, lang === 'he' ? /לשלוח לניתוח ה-AI של SPOT|ניתוח ה-AI של SPOT\./ : /SPOT's AI analysis/, `${preset}/${lang}`);
      }
      assert.match(full, lang === 'he' ? /לשלוח לניתוח ה-AI של SPOT/ : /send it to SPOT's AI analysis/);
    }
    const en = buildAgentConnectionPrompt('https://example.test/api/mcp', 'en', 'full_access');
    assert.match(en, /A clear request \("I ate 200 g rice"\): search without asking, and ask only before you log/);
    const he = buildAgentConnectionPrompt('https://example.test/api/mcp', 'he', 'full_access');
    assert.match(he, /בקשה ברורה \("אכלתי 200 גרם אורז"\): חפש בלי לשאול/);
  });
});

describe('notice about updated agent instructions (src/lib/agentGuide.ts)', () => {
  it('the update text is short, names only real tools and holds no connection steps', async () => {
    const { AGENT_GUIDE_UPDATE } = await import('../agentGuide');
    process.env.MCP_AGENT_TOKENS_ENABLED = 'true';
    const store = await import('../serverStore');
    await store.updateTraineeAtomic(traineeId, (t) => ({ ...t, agentTokens: [], agentAccessDisabled: false }));
    const made = await lib.createAgentToken(traineeId, { name: 'Tools', preset: 'food_diary' });
    assert.ok(made.ok);
    const listed = ((await (await rpc('tools/list', {}, made.ok ? made.token : null)).json()).result.tools as { name: string }[]).map((t) => t.name);
    for (const lang of ['he', 'en'] as const) {
      const text = AGENT_GUIDE_UPDATE[lang];
      assert.ok(text.length < 1300, `${lang} ${text.length}`);
      const named = text.match(/[a-z]+(?:_[a-z]+)+/g) || [];
      assert.ok(named.length >= 2);
      for (const t of named) assert.ok(listed.includes(t), `${lang}: ${t} is not a tool of a diary agent`);
      assert.doesNotMatch(text, /spot_pat_|https?:/);
    }
  });

  it('only for a working agent that writes to the diary and has an older prompt', async () => {
    const { AGENT_GUIDE_VERSION } = await import('../agentGuide');
    const tk = (extra: Record<string, unknown> = {}) => ({ id: 'a', name: 'x', hash: 'h', scopes: ['diary:write'], preset: 'food_diary', sv: 1, createdAt: '2026-01-01T00:00:00.000Z', ...extra }) as never;
    const notice = (tokens: never[], extra = {}) => lib.agentGuideNoticeFor({ agentTokens: tokens, sessionVersion: 1, ...extra });
    process.env.MCP_AGENT_TOKENS_ENABLED = 'true';
    assert.equal(notice([tk()])!.version, AGENT_GUIDE_VERSION);
    assert.equal(notice([]), undefined);
    assert.equal(notice([tk()])!.read, undefined, 'unread');
    assert.equal(notice([tk({ guideVersion: AGENT_GUIDE_VERSION })])!.read, true, 'copied or dismissed: stays as read');
    assert.equal(notice([tk({ guideVersion: AGENT_GUIDE_VERSION, createdAt: '2099-01-01T00:00:00.000Z' })]), undefined, 'connected after the news');
    assert.equal(notice([tk({ guideVersion: AGENT_GUIDE_VERSION }), tk()])!.read, undefined, 'one agent is still behind');
    assert.equal(notice([tk({ scopes: ['water:write'] })]), undefined, 'nothing new for a water-only agent');
    assert.equal(notice([tk({ revokedAt: 'x' })]), undefined);
    assert.equal(notice([tk({ expiresAt: '2020-01-01T00:00:00.000Z' })]), undefined);
    assert.equal(notice([tk({ sv: 2 })]), undefined);
    assert.equal(notice([tk()], { agentAccessDisabled: true }), undefined);
    const seen = lib.markAgentGuideSeen([tk()], 999)!;
    assert.equal(seen[0].guideVersion, AGENT_GUIDE_VERSION, 'never above the version the server knows');
    assert.equal(lib.markAgentGuideSeen(seen, 1), seen, 'never goes back');
  });

  it('reaches the trainee\'s own sync, stays as read once marked, and marks nothing else', async () => {
    const store = await import('../serverStore');
    const { AGENT_GUIDE_VERSION } = await import('../agentGuide');
    process.env.MCP_AGENT_TOKENS_ENABLED = 'true';
    const push = { id: 'p1', title: 't', body: 'b', sentAt: '2026-12-20T10:00:00.000Z' };
    await store.updateTraineeAtomic(traineeId, (t) => ({ ...t, agentAccessDisabled: false, agentTokens: [], pushHistory: [push] }) as never);
    const made = await lib.createAgentToken(traineeId, { name: 'Old', preset: 'food_diary' });
    assert.ok(made.ok);
    await store.updateTraineeAtomic(traineeId, (t) => ({ ...t, agentTokens: t.agentTokens!.map((e) => ({ ...e, createdAt: '2026-01-01T00:00:00.000Z' })) }));
    const boot = async () => (await (await data.GET(mk('/api/data', 'GET', { cookie }))).json()).trainees[0];
    let me = await boot();
    assert.equal(me.agentGuideNotice.version, AGENT_GUIDE_VERSION);
    assert.equal(me.agentTokens, undefined, 'the tokens themselves never leave the server');
    const mark = await data.POST(mk('/api/data', 'POST', { cookie }, { action: 'mark-notifications-read', agentGuideVersion: AGENT_GUIDE_VERSION, pushHistoryIds: [] }));
    assert.equal(mark.status, 200);
    me = await boot();
    assert.equal(me.agentGuideNotice.read, true);
    assert.equal(me.pushHistory[0].readAt, undefined, 'the other notifications stay unread');
    const entry = (await store.getSingleTraineeFromServer(traineeId))!.agentTokens![0];
    assert.ok(entry.hash && !entry.revokedAt, 'the agent stays connected');
    await lib.revokeAllAgentTokens(traineeId);
    const fresh = await lib.createAgentToken(traineeId, { name: 'New', preset: 'food_diary', guideVersion: AGENT_GUIDE_VERSION });
    assert.ok(fresh.ok);
    await store.updateTraineeAtomic(traineeId, (t) => ({ ...t, agentTokens: t.agentTokens!.map((e) => (e.revokedAt ? e : { ...e, createdAt: '2099-01-01T00:00:00.000Z' })) }));
    assert.equal((await boot()).agentGuideNotice, undefined, 'an agent connected with the current prompt gets no notice');
  });
});
