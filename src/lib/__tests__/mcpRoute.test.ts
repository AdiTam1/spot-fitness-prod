/**
 * Integration tests for the MCP proof-of-concept endpoint (/api/mcp, tool log_water),
 * in-process against the local-file store.
 */
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { NextRequest } from 'next/server';

const env = process.env as Record<string, string | undefined>;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spot-mcp-it-'));
const originalCwd = process.cwd();
process.chdir(tmp);
for (const k of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY', 'SUPABASE_ANON_KEY', 'NEXT_PUBLIC_SUPABASE_URL', 'NEXT_PUBLIC_SUPABASE_ANON_KEY']) delete env[k];
env.NODE_ENV = 'test';
env.AUTH_SECRET = 'mcp-test-secret';
env.COACH_EMAIL = 'admin@mcp.test';
env.COACH_PASSWORD = 'Admin-Pass-1';
env.COACH_INVITE_CODE = 'mcp-invite';
const TOKEN = 'mcp-poc-token-0123456789abcdef0123456789abcdef';

type Handler = (req: NextRequest) => Promise<Response> | Response;
let mcp: Record<string, Handler>;
let data: Record<string, Handler>;
let n = 0;
let cookie = '';
let traineeId = '';

function mk(url: string, method: string, headers: Record<string, string>, body?: unknown) {
  const h: Record<string, string> = { 'x-real-ip': `198.51.100.${(n++ % 250) + 1}`, ...headers };
  if (body !== undefined) h['content-type'] = 'application/json';
  return new NextRequest(`http://localhost${url}`, { method, headers: h, body: body !== undefined ? JSON.stringify(body) : undefined });
}

let rpcId = 0;
const rpc = (method: string, params: unknown, token: string | null = TOKEN) =>
  mcp.POST(
    mk('/api/mcp', 'POST', {
      accept: 'application/json, text/event-stream',
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    }, { jsonrpc: '2.0', id: ++rpcId, method, params })
  );
const callWater = async (args: Record<string, unknown>) => {
  const res = await rpc('tools/call', { name: 'log_water', arguments: args });
  assert.equal(res.status, 200);
  return (await res.json()).result;
};
const todayWaterCups = async (): Promise<number> => {
  const res = await data.GET(mk('/api/data?fullHistory=1', 'GET', { cookie }));
  const t = (await res.json()).trainees[0];
  const today = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(new Date());
  return t.logs?.[today]?.waterCups ?? 0;
};

before(async () => {
  const sess = (await import('../../app/api/auth/session/route')) as unknown as Record<string, Handler>;
  mcp = (await import('../../app/api/mcp/route')) as unknown as Record<string, Handler>;
  data = (await import('../../app/api/data/route')) as unknown as Record<string, Handler>;
  const res = await sess.POST(
    mk('/api/auth/session', 'POST', {}, { action: 'register', name: 'Mcp Trainee', email: 'm@mcp.test', password: 'M-Pass-12345', inviteCode: 'mcp-invite' })
  );
  const json = await res.json();
  traineeId = json.user.id;
  cookie = res.headers.getSetCookie().find((c) => c.startsWith('spot_session_token='))!.split(';')[0];
});
after(() => {
  process.chdir(originalCwd);
  fs.rmSync(tmp, { recursive: true, force: true });
});

describe('/api/mcp (PoC)', () => {
  it('fails closed (404) when the PoC env is not configured', async () => {
    delete env.MCP_POC_TOKEN;
    delete env.MCP_POC_TRAINEE_ID;
    assert.equal((await rpc('tools/list', {})).status, 404);
    env.MCP_POC_TOKEN = 'short';
    env.MCP_POC_TRAINEE_ID = traineeId;
    assert.equal((await rpc('tools/list', {})).status, 404, 'a token under 32 chars must not enable the endpoint');
    env.MCP_POC_TOKEN = TOKEN;
  });

  it('rejects missing, wrong and cookie-only credentials with 401', async () => {
    assert.equal((await rpc('tools/list', {}, null)).status, 401);
    assert.equal((await rpc('tools/list', {}, 'x'.repeat(TOKEN.length))).status, 401);
    const viaCookie = await mcp.POST(
      mk('/api/mcp', 'POST', { cookie, accept: 'application/json, text/event-stream' }, { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })
    );
    assert.equal(viaCookie.status, 401, 'the session cookie must not authenticate the MCP endpoint');
  });

  it('only allows POST', async () => {
    assert.equal((await mcp.GET(mk('/api/mcp', 'GET', { authorization: `Bearer ${TOKEN}` }))).status, 405);
    assert.equal((await mcp.DELETE(mk('/api/mcp', 'DELETE', { authorization: `Bearer ${TOKEN}` }))).status, 405);
  });

  it('lists exactly one tool: log_water', async () => {
    const res = await rpc('tools/list', {});
    assert.equal(res.status, 200);
    const tools = (await res.json()).result.tools as { name: string }[];
    assert.deepEqual(tools.map((t) => t.name), ['log_water']);
  });

  it('adds water, is visible through /api/data, and accumulates', async () => {
    const r1 = await callWater({ amount_ml: 500, idempotency_key: 'drink-0001-aaaa' });
    assert.notEqual(r1.isError, true);
    assert.equal(r1.structuredContent.totalMl, 500);
    assert.equal(await todayWaterCups(), 2);
    const r2 = await callWater({ amount_ml: 250, idempotency_key: 'drink-0002-aaaa' });
    assert.equal(r2.structuredContent.totalMl, 750);
    assert.equal(await todayWaterCups(), 3);
  });

  it('is idempotent: replaying the same key does not double count', async () => {
    const replay = await callWater({ amount_ml: 500, idempotency_key: 'drink-0001-aaaa' });
    assert.equal(replay.structuredContent.replayed, true);
    assert.equal(replay.structuredContent.addedMl, 0);
    assert.equal(await todayWaterCups(), 3);
  });

  it('rejects invalid amounts and malformed keys without writing', async () => {
    for (const args of [{ amount_ml: 0 }, { amount_ml: 49 }, { amount_ml: 2001 }, { amount_ml: 250.5 }, { amount_ml: -300 }, { amount_ml: 250, idempotency_key: 'short' }]) {
      const res = await rpc('tools/call', { name: 'log_water', arguments: args });
      const body = await res.json();
      assert.ok(body.error || body.result?.isError, `expected rejection for ${JSON.stringify(args)}`);
    }
    assert.equal(await todayWaterCups(), 3);
  });

  it('enforces the 50-cup daily cap', async () => {
    // 3 cups so far: 5 x 2000 ml (8 cups each) -> 43, then 1750 ml (7 cups) -> exactly 50.
    for (let i = 0; i < 5; i++) {
      const r = await callWater({ amount_ml: 2000, idempotency_key: `fill-${i}-aaaaaaaa` });
      assert.notEqual(r.isError, true);
    }
    const last = await callWater({ amount_ml: 1750, idempotency_key: 'fill-last-aaaa' });
    assert.notEqual(last.isError, true);
    assert.equal(await todayWaterCups(), 50);
    const over = await callWater({ amount_ml: 250, idempotency_key: 'over-0001-aaaa' });
    assert.equal(over.isError, true);
    assert.match(over.content[0].text, /DAILY_CAP/);
    assert.equal(await todayWaterCups(), 50);
  });
});

describe('/api/mcp hardening', () => {
  const post = (body: unknown, headers: Record<string, string> = {}, raw?: string) =>
    mcp.POST(
      new NextRequest('http://localhost/api/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${TOKEN}`,
          'x-real-ip': `203.0.113.${(n++ % 250) + 1}`,
          ...headers,
        },
        body: raw ?? JSON.stringify(body),
      })
    );
  const call = (args: Record<string, unknown>) => ({
    jsonrpc: '2.0', id: ++rpcId, method: 'tools/call', params: { name: 'log_water', arguments: args },
  });
  const cupsNow = () => todayWaterCups();

  it('rejects JSON-RPC batches so one HTTP request cannot bypass the rate limit', async () => {
    const before = await cupsNow();
    const batch = Array.from({ length: 5 }, (_, i) => call({ amount_ml: 50, idempotency_key: `batch-${i}-aaaaaaaa` }));
    const res = await post(batch);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).error.code, -32600);
    assert.equal(await cupsNow(), before, 'no batch entry may have been executed');
  });

  it('requires idempotency_key', async () => {
    const before = await cupsNow();
    const body = await (await post(call({ amount_ml: 50 }))).json();
    assert.ok(body.error || body.result?.isError);
    assert.equal(await cupsNow(), before);
  });

  it('rejects reusing an idempotency_key with a different amount', async () => {
    // Use a fresh trainee-day-independent check: the cap test above filled the day, so use a clean replay of an old key.
    const res = await post(call({ amount_ml: 100, idempotency_key: 'drink-0001-aaaa' }));
    const result = (await res.json()).result;
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /IDEMPOTENCY_CONFLICT/);
  });

  it('rejects any Origin that is not explicitly allowed (403), allows none-or-listed', async () => {
    const evil = await post(call({ amount_ml: 50, idempotency_key: 'origin-0001-aaa' }), { origin: 'https://evil.example' });
    assert.equal(evil.status, 403);
    env.MCP_POC_ALLOWED_ORIGINS = 'https://agent.example';
    const listed = await post({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/list', params: {} }, { origin: 'https://agent.example' });
    assert.equal(listed.status, 200);
    delete env.MCP_POC_ALLOWED_ORIGINS;
  });

  it('the new MCP_ALLOWED_ORIGINS name works, merges with the legacy name, and unlisted origins stay rejected', async () => {
    const tl = { jsonrpc: '2.0', id: ++rpcId, method: 'tools/list', params: {} };
    env.MCP_ALLOWED_ORIGINS = 'https://new.example';
    env.MCP_POC_ALLOWED_ORIGINS = 'https://old.example';
    try {
      assert.equal((await post({ ...tl, id: ++rpcId }, { origin: 'https://new.example' })).status, 200);
      assert.equal((await post({ ...tl, id: ++rpcId }, { origin: 'https://old.example' })).status, 200);
      assert.equal((await post({ ...tl, id: ++rpcId }, { origin: 'https://evil.example' })).status, 403);
    } finally {
      delete env.MCP_ALLOWED_ORIGINS;
      delete env.MCP_POC_ALLOWED_ORIGINS;
    }
  });

  it('answers 413 for an oversized body and 400 for malformed JSON', async () => {
    const big = await post(null, {}, JSON.stringify({ pad: 'x'.repeat(20 * 1024) }));
    assert.equal(big.status, 413);
    const bad = await post(null, {}, '{not json');
    assert.equal(bad.status, 400);
    assert.equal((await bad.json()).error.code, -32700);
  });

  it('throttles repeated failed authentication per IP but never blocks the right token', async () => {
    const ip = { 'x-real-ip': '198.18.0.77' };
    const list = { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} };
    for (let i = 0; i < 10; i++) {
      assert.equal((await post({}, { ...ip, authorization: 'Bearer wrong-token-' + i })).status, 401);
    }
    assert.equal((await post({}, { ...ip, authorization: 'Bearer wrong-again' })).status, 429);
    // The legitimate client behind the same IP is not locked out.
    assert.equal((await post(list, ip)).status, 200);
  });

  it('a pinned sessionVersion that no longer matches revokes the agent (REVOKED), and writes nothing', async () => {
    const before = await cupsNow();
    env.MCP_POC_SESSION_VERSION = '99';
    const res = await post(call({ amount_ml: 50, idempotency_key: 'revoked-0001-aa' }));
    const result = (await res.json()).result;
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /REVOKED/);
    delete env.MCP_POC_SESSION_VERSION;
    assert.equal(await cupsNow(), before);
  });

  it('a matching pin works; a malformed pin or a missing pin in production fails closed (404)', async () => {
    env.MCP_POC_SESSION_VERSION = '1';
    const ok = await post({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/list', params: {} });
    assert.equal(ok.status, 200);
    for (const bad of ['abc', '0', '-2', '1.5']) {
      env.MCP_POC_SESSION_VERSION = bad;
      assert.equal((await post({})).status, 404, `malformed pin accepted: ${bad}`);
    }
    delete env.MCP_POC_SESSION_VERSION;
    const nodeEnv = env.NODE_ENV;
    env.NODE_ENV = 'production';
    assert.equal((await post({})).status, 404, 'production without a pin must fail closed');
    env.NODE_ENV = nodeEnv;
  });

  it('refuses weak tokens even when long enough', async () => {
    for (const weak of ['a'.repeat(40), 'abcabcabcabcabcabcabcabcabcabcabcabc', 'has space in token 0123456789abcdef01234567']) {
      env.MCP_POC_TOKEN = weak;
      assert.equal((await post({}, { authorization: `Bearer ${weak}` })).status, 404, `weak token accepted: ${weak}`);
    }
    env.MCP_POC_TOKEN = TOKEN;
  });
});

describe('createMcpServer error handling', () => {
  it('never forwards internal error text to the agent', async () => {
    const { createMcpServer } = await import('../mcpServer');
    const { Client } = await import('@modelcontextprotocol/sdk/client/index.js');
    const { InMemoryTransport } = await import('@modelcontextprotocol/sdk/inMemory.js');
    const logged: unknown[] = [];
    const server = createMcpServer('t-1', {
      logWater: async () => { throw new Error('PGRST301 password=hunter2 host=db.internal:5432'); },
      onInternalError: (e) => logged.push(e),
    });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'test', version: '1' });
    await Promise.all([server.connect(st), client.connect(ct)]);
    const res = await client.callTool({ name: 'log_water', arguments: { amount_ml: 250, idempotency_key: 'err-0001-aaaa' } });
    const text = JSON.stringify(res);
    assert.equal(res.isError, true);
    assert.ok(!/hunter2|PGRST|db\.internal/.test(text), 'internal error text leaked to the agent: ' + text);
    assert.equal(logged.length, 1, 'the failure must be logged server-side');
    await client.close();
  });
});

describe('/api/mcp browser agents (CORS for allowlisted origins only)', () => {
  const ALLOWED = 'https://agent.example';
  const opts = (origin?: string, extra: Record<string, string> = {}) =>
    mcp.OPTIONS(
      new NextRequest('http://localhost/api/mcp', {
        method: 'OPTIONS',
        headers: {
          'x-real-ip': `192.0.2.${(n++ % 250) + 1}`,
          ...(origin ? { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'authorization,content-type' } : {}),
          ...extra,
        },
      })
    );
  const list = (origin?: string) =>
    mcp.POST(
      new NextRequest('http://localhost/api/mcp', {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          authorization: `Bearer ${TOKEN}`,
          'x-real-ip': `203.0.113.${(n++ % 250) + 1}`,
          ...(origin ? { origin } : {}),
        },
        body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcId, method: 'tools/list', params: {} }),
      })
    );

  it('an unlisted Origin is rejected with a reason, and the reason is logged without leaking into CORS', async () => {
    const res = await list('https://evil.example');
    assert.equal(res.status, 403);
    assert.deepEqual(await res.json(), { error: 'Forbidden', reason: 'origin_not_allowed' });
    assert.equal(res.headers.get('access-control-allow-origin'), null);
  });

  it('preflight: allowlisted origin gets CORS headers, an unlisted one gets 403 and none', async () => {
    env.MCP_POC_ALLOWED_ORIGINS = ALLOWED;
    const ok = await opts(ALLOWED);
    assert.equal(ok.status, 204);
    assert.equal(ok.headers.get('access-control-allow-origin'), ALLOWED);
    assert.match(ok.headers.get('access-control-allow-headers') || '', /authorization/);
    assert.equal(ok.headers.get('access-control-allow-credentials'), null, 'credentials must never be allowed');
    assert.notEqual(ok.headers.get('access-control-allow-origin'), '*');
    const bad = await opts('https://evil.example');
    assert.equal(bad.status, 403);
    assert.equal(bad.headers.get('access-control-allow-origin'), null);
    delete env.MCP_POC_ALLOWED_ORIGINS;
  });

  it('a real call from an allowlisted origin works and carries ACAO; without Origin there is no CORS header', async () => {
    env.MCP_POC_ALLOWED_ORIGINS = ALLOWED;
    const withOrigin = await list(ALLOWED);
    assert.equal(withOrigin.status, 200);
    assert.equal(withOrigin.headers.get('access-control-allow-origin'), ALLOWED);
    assert.match(withOrigin.headers.get('vary') || '', /Origin/i);
    const noOrigin = await list();
    assert.equal(noOrigin.status, 200);
    assert.equal(noOrigin.headers.get('access-control-allow-origin'), null);
    delete env.MCP_POC_ALLOWED_ORIGINS;
  });

  it('a request without a token from an allowlisted origin is still 401 (CORS is not authentication)', async () => {
    env.MCP_POC_ALLOWED_ORIGINS = ALLOWED;
    const res = await mcp.POST(
      new NextRequest('http://localhost/api/mcp', {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', origin: ALLOWED, 'x-real-ip': '192.0.2.250' },
        body: '{}',
      })
    );
    assert.equal(res.status, 401);
    delete env.MCP_POC_ALLOWED_ORIGINS;
  });

  it('OPTIONS fails closed (404) when the PoC is not configured', async () => {
    const t = env.MCP_POC_TOKEN;
    delete env.MCP_POC_TOKEN;
    assert.equal((await opts(ALLOWED)).status, 404);
    env.MCP_POC_TOKEN = t;
  });
});
