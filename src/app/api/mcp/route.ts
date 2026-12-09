/**
 * MCP proof of concept (stage 0): a remote MCP server over Streamable HTTP exposing
 * ONE write tool, `log_water`, for ONE trainee.
 *
 * Auth here is a static bearer token and is NOT the final design (stage 1 replaces it
 * with OAuth 2.1 + per-agent scoped, revocable tokens). It fails closed: unless
 * MCP_POC_TOKEN (strong, >= 32 chars) and MCP_POC_TRAINEE_ID are set, every request
 * answers 404. No cookie is read, so there is no CSRF surface and verifyCsrfOrigin
 * does not apply.
 *
 * Hardening, in request order: config (strong token, revocation pin) -> Origin check ->
 * constant-time token check (failures only are counted per IP, in memory and in the shared DB
 * limiter) -> per-token rate limit (memory + DB) -> bounded body -> reject JSON-RPC batches ->
 * stateless server per request (plain JSON, no SSE, no sessions).
 *
 * Revocation: MCP_POC_SESSION_VERSION pins the trainee's sessionVersion (mandatory in
 * production). Changing the password or "log out everywhere" bumps it, and every tool call
 * then answers REVOKED until the owner issues a new token and updates the pin.
 */
import { NextRequest, NextResponse } from 'next/server';
import crypto from 'node:crypto';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { checkRateLimit, getClientIp } from '@/lib/serverAuth';
import { consumePersistentRateLimitsSql } from '@/lib/supabase';
import { readJsonBounded } from '@/lib/boundedBody';
import { createMcpServer } from '@/lib/mcpServer';
import { MAX_AGENT_IMAGE_BYTES, mediaToolsEnabled } from '@/lib/mcpMedia';
import { agentTokensEnabled, authenticateAgentToken, AGENT_TOKEN_PREFIX, type AgentAuthResult } from '@/lib/agentTokens';
import { withTelemetryHandler, type ApiTelemetryContext } from '@/lib/telemetry/withApiTelemetry';

export const dynamic = 'force-dynamic';
// AI tools run the app's own analysis handlers in-process (Gemini calls can take tens of seconds). 60 s is the most a
// Hobby plan allows without Fluid Compute; the AI tools give up after AI_CALL_TIMEOUT_MS so the agent gets a clear answer.
export const maxDuration = 60;
export const fetchCache = 'force-no-store';

const MAX_BODY_BYTES = 16 * 1024;
// Only tokens that may upload images get a larger body: base64 of MAX_AGENT_IMAGE_BYTES (x4/3) plus the JSON-RPC
// envelope. Kept close to the image cap: every byte of a request crosses Vercel (Fast Origin Transfer budget).
const MAX_IMAGE_BODY_BYTES = Math.ceil((MAX_AGENT_IMAGE_BYTES * 4) / 3) + 64 * 1024;
const MIN_TOKEN_LENGTH = 32;
const MIN_DISTINCT_CHARS = 10;
const TOKEN_CHARSET = /^[A-Za-z0-9._~+/=-]+$/;
const FAILED_AUTH_MAX = 10; // failed attempts per window, per IP (in-memory layer)
const FAILED_AUTH_WINDOW_SEC = 600;

function sha256(value: string): Buffer {
  return crypto.createHash('sha256').update(value).digest();
}

function isStrongToken(token: string): boolean {
  return (
    token.length >= MIN_TOKEN_LENGTH &&
    token.length <= 256 &&
    TOKEN_CHARSET.test(token) &&
    new Set(token).size >= MIN_DISTINCT_CHARS
  );
}

function getPocConfig(): { token: string; traineeId: string; sessionVersion?: number } | null {
  const token = process.env.MCP_POC_TOKEN || '';
  const traineeId = process.env.MCP_POC_TRAINEE_ID || '';
  if (!isStrongToken(token) || !traineeId) return null;
  const rawSv = (process.env.MCP_POC_SESSION_VERSION || '').trim();
  let sessionVersion: number | undefined;
  if (rawSv) {
    sessionVersion = Number(rawSv);
    if (!Number.isInteger(sessionVersion) || sessionVersion < 1) return null; // malformed pin: fail closed
  } else if (process.env.NODE_ENV === 'production') {
    return null; // in production the revocation pin is mandatory
  }
  return { token, traineeId, sessionVersion };
}

/** Browsers send Origin; MCP clients (Claude, ChatGPT, SDKs) do not. Reject any unlisted Origin (DNS-rebinding / browser abuse). */
function originAllowed(request: NextRequest): boolean {
  const origin = request.headers.get('origin');
  if (!origin) return true;
  // MCP_ALLOWED_ORIGINS is the current name; the stage-0 name MCP_POC_ALLOWED_ORIGINS is still read so existing deployments keep working.
  const allowed = [process.env.MCP_ALLOWED_ORIGINS, process.env.MCP_POC_ALLOWED_ORIGINS]
    .filter(Boolean)
    .join(',')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return allowed.includes(origin);
}

/** Printable-ASCII, length-capped copy of the Origin header for logs (attacker-controlled). */
function safeOrigin(request: NextRequest): string {
  return (request.headers.get('origin') || '').slice(0, 120).replace(/[^\x20-\x7e]/g, '?');
}

const CORS_ALLOW_HEADERS = 'authorization, content-type, accept, mcp-protocol-version, mcp-session-id, last-event-id';

/**
 * CORS only for explicitly allowlisted origins (MCP_ALLOWED_ORIGINS, legacy MCP_POC_ALLOWED_ORIGINS). Never wildcard, never credentials:
 * the token travels in the Authorization header, not in cookies.
 */
function withCors(request: NextRequest, response: NextResponse): NextResponse {
  const origin = request.headers.get('origin');
  if (origin && originAllowed(request)) {
    response.headers.set('Access-Control-Allow-Origin', origin);
    response.headers.append('Vary', 'Origin');
  }
  return response;
}

function bearerMatches(request: NextRequest, expected: string): boolean {
  const m = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') || '');
  if (!m) return false;
  // Hash both sides so the comparison is constant-time regardless of length.
  return crypto.timingSafeEqual(sha256(m[1]), sha256(expected));
}

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return NextResponse.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store', ...headers },
  });
}

const rpcError = (status: number, code: number, message: string) =>
  json(status, { jsonrpc: '2.0', error: { code, message }, id: null });

async function handlePost(request: NextRequest, ctx: ApiTelemetryContext): Promise<NextResponse> {
  const config = getPocConfig();
  const patEnabled = agentTokensEnabled();
  if (!config && !patEnabled) return json(404, { error: 'Not found' });

  if (!originAllowed(request)) {
    ctx.setErrorCode('MCP_ORIGIN_REJECTED', `origin not allowed: ${safeOrigin(request)}`);
    return json(403, { error: 'Forbidden', reason: 'origin_not_allowed' });
  }

  const ip = getClientIp(request);

  // Personal agent token (stage 1) takes precedence when the presented bearer has its prefix.
  const presented = /^Bearer\s+(\S+)$/i.exec(request.headers.get('authorization') || '')?.[1] || '';
  let agent: AgentAuthResult | null = null;
  if (patEnabled && presented.startsWith(AGENT_TOKEN_PREFIX)) {
    agent = await authenticateAgentToken(presented);
  }
  const staticOk = !agent && config ? bearerMatches(request, config.token) : false;
  const principalId = agent ? agent.entry.id : config ? sha256(config.token).toString('hex').slice(0, 32) : 'none';
  const tokenId = principalId;

  if (!agent && !staticOk) {
    // A request WITHOUT any credential is plain discovery (shared cloud egress IPs probe like this): answer 401 without
    // counting it against the IP, so one noisy client cannot lock out everybody behind the same address.
    if (!presented) {
      ctx.setErrorCode('MCP_UNAUTHORIZED', 'missing bearer token');
      return json(401, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
    }
    // Only FAILED attempts are counted against the IP, so a legitimate client that shares an IP with an
    // attacker is never locked out. Two layers: per-process memory (fast) and the shared DB limiter.
    const mem = checkRateLimit(`mcp-poc-fail:${ip}`, FAILED_AUTH_MAX, FAILED_AUTH_WINDOW_SEC);
    const db = await consumePersistentRateLimitsSql({
      actorKey: `mcp:fail:${ip}`,
      hourLimit: 30,
      dayLimit: 100,
    });
    if (!mem.allowed || (db.available && !db.allowed)) {
      ctx.setErrorCode('MCP_LOCKED_OUT', 'too many failed attempts');
      return json(429, { error: 'Too many requests' }, { 'Retry-After': String(db.retryAfterSec || FAILED_AUTH_WINDOW_SEC) });
    }
    ctx.setErrorCode('MCP_UNAUTHORIZED', 'invalid bearer token');
    return json(401, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
  }
  const traineeId = agent ? agent.traineeId : config!.traineeId;
  ctx.setActor({ id: traineeId, role: 'trainee' });

  const limit = checkRateLimit(`mcp-poc:${tokenId}`, 30, 60);
  if (!limit.allowed) {
    return json(429, { error: 'Too many requests' }, { 'Retry-After': String(limit.resetInSec) });
  }
  // Shared across serverless instances (fails open if the DB limiter is unavailable, like login).
  const persistent = await consumePersistentRateLimitsSql({
    actorKey: `mcp:token:${tokenId}`,
    hourLimit: 600,
    dayLimit: 5000,
  });
  if (persistent.available && !persistent.allowed) {
    ctx.setErrorCode('MCP_RATE_LIMITED', 'persistent limit reached');
    return json(429, { error: 'Too many requests' }, { 'Retry-After': String(persistent.retryAfterSec || 300) });
  }

  const body = await readJsonBounded(request, agent?.entry.scopes.includes('media:write') && mediaToolsEnabled() ? MAX_IMAGE_BODY_BYTES : MAX_BODY_BYTES);
  if (!body.ok) {
    return body.reason === 'too_large'
      ? rpcError(413, -32600, 'Payload too large')
      : rpcError(400, -32700, 'Parse error');
  }
  // One HTTP request = one tool call, so the rate limit above really bounds writes.
  if (Array.isArray(body.value)) {
    return rpcError(400, -32600, 'Batch requests are not supported');
  }

  const server = createMcpServer(traineeId, {
    guideUrl: `${request.nextUrl.origin}/llms.txt`,
    requiredSessionVersion: agent ? undefined : config!.sessionVersion,
    agentToken: agent ? { id: agent.entry.id, hash: agent.entry.hash } : undefined,
    scopes: agent ? agent.entry.scopes : undefined,
    onToolResult: ({ tool, status, result }) =>
      ctx.recordAudit({
        category: 'mcp',
        action: `mcp.${tool}`,
        status,
        targetTraineeId: traineeId,
        metadata: {
          ...(agent ? { agentId: agent.entry.id, agentName: agent.entry.name } : { agent: 'static-token' }),
          ...(result && 'ok' in result && result.ok
            ? { addedMl: result.addedMl, replayed: result.replayed }
            : result && 'code' in result && result.code
              ? { code: result.code }
              : {}),
          ...(result && 'hint' in result && result.hint ? { hint: result.hint } : {}),
        },
      }),
    onInternalError: (error) => console.error('[mcp] tool failed:', error),
  });
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    const res = await transport.handleRequest(request, { parsedBody: body.value });
    return new NextResponse(res.body, {
      status: res.status,
      headers: new Headers(res.headers),
    });
  } finally {
    await transport.close().catch(() => undefined);
    await server.close().catch(() => undefined);
  }
}

export const POST = withTelemetryHandler('/api/mcp', async (request, ctx) =>
  withCors(request, await handlePost(request, ctx))
);

/** CORS preflight: answered without credentials; only allowlisted origins get CORS headers (others: 403). */
export const OPTIONS = withTelemetryHandler('/api/mcp', async (request, ctx) => {
  if (!getPocConfig() && !agentTokensEnabled()) return json(404, { error: 'Not found' });
  if (!request.headers.get('origin')) {
    return new NextResponse(null, { status: 204, headers: { Allow: 'POST, OPTIONS', 'Cache-Control': 'no-store' } });
  }
  if (!originAllowed(request)) {
    ctx.setErrorCode('MCP_ORIGIN_REJECTED', `preflight origin not allowed: ${safeOrigin(request)}`);
    return json(403, { error: 'Forbidden', reason: 'origin_not_allowed' });
  }
  return withCors(
    request,
    new NextResponse(null, {
      status: 204,
      headers: {
        'Access-Control-Allow-Methods': 'POST, OPTIONS',
        'Access-Control-Allow-Headers': CORS_ALLOW_HEADERS,
        'Access-Control-Max-Age': '600',
        'Cache-Control': 'no-store',
      },
    })
  );
});

// Stateless server: no standalone SSE stream and no session to delete.
const methodNotAllowed = withTelemetryHandler('/api/mcp', async () =>
  json(405, { error: 'Method not allowed' }, { Allow: 'POST' })
);
export const GET = methodNotAllowed;
export const DELETE = methodNotAllowed;
