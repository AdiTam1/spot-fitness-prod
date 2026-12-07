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
 * Hardening, in request order: config -> Origin check -> brute-force lockout (per IP)
 * -> constant-time token check -> per-token rate limit -> bounded body -> reject JSON-RPC
 * batches -> stateless server per request (plain JSON, no SSE, no sessions).
 */
import { NextRequest, NextResponse } from 'next/server';
import crypto from 'node:crypto';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { checkRateLimit, getClientIp, getRateLimitStatusInMemory } from '@/lib/serverAuth';
import { readJsonBounded } from '@/lib/boundedBody';
import { createMcpServer } from '@/lib/mcpServer';
import { withTelemetryHandler } from '@/lib/telemetry/withApiTelemetry';

export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

const MAX_BODY_BYTES = 16 * 1024;
const MIN_TOKEN_LENGTH = 32;
const MIN_DISTINCT_CHARS = 10;
const TOKEN_CHARSET = /^[A-Za-z0-9._~+/=-]+$/;
const FAILED_AUTH_MAX = 10;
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

function getPocConfig(): { token: string; traineeId: string } | null {
  const token = process.env.MCP_POC_TOKEN || '';
  const traineeId = process.env.MCP_POC_TRAINEE_ID || '';
  if (!isStrongToken(token) || !traineeId) return null;
  return { token, traineeId };
}

/** Browsers send Origin; MCP clients (Claude, ChatGPT, SDKs) do not. Reject any unlisted Origin (DNS-rebinding / browser abuse). */
function originAllowed(request: NextRequest): boolean {
  const origin = request.headers.get('origin');
  if (!origin) return true;
  const allowed = (process.env.MCP_POC_ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return allowed.includes(origin);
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

export const POST = withTelemetryHandler('/api/mcp', async (request, ctx) => {
  const config = getPocConfig();
  if (!config) return json(404, { error: 'Not found' });

  if (!originAllowed(request)) {
    ctx.setErrorCode('MCP_ORIGIN_REJECTED', 'origin not allowed');
    return json(403, { error: 'Forbidden' });
  }

  const ip = getClientIp(request);
  const failKey = `mcp-poc-fail:${ip}`;
  if (getRateLimitStatusInMemory(failKey, FAILED_AUTH_MAX).remaining <= 0) {
    ctx.setErrorCode('MCP_LOCKED_OUT', 'too many failed attempts');
    return json(429, { error: 'Too many requests' }, { 'Retry-After': String(FAILED_AUTH_WINDOW_SEC) });
  }

  if (!bearerMatches(request, config.token)) {
    checkRateLimit(failKey, FAILED_AUTH_MAX, FAILED_AUTH_WINDOW_SEC);
    ctx.setErrorCode('MCP_UNAUTHORIZED', 'invalid bearer token');
    return json(401, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
  }
  ctx.setActor({ id: config.traineeId, role: 'trainee' });

  const limit = checkRateLimit(`mcp-poc:${sha256(config.token).toString('hex')}`, 30, 60);
  if (!limit.allowed) {
    return json(429, { error: 'Too many requests' }, { 'Retry-After': String(limit.resetInSec) });
  }

  const body = await readJsonBounded(request, MAX_BODY_BYTES);
  if (!body.ok) {
    return body.reason === 'too_large'
      ? rpcError(413, -32600, 'Payload too large')
      : rpcError(400, -32700, 'Parse error');
  }
  // One HTTP request = one tool call, so the rate limit above really bounds writes.
  if (Array.isArray(body.value)) {
    return rpcError(400, -32600, 'Batch requests are not supported');
  }

  const server = createMcpServer(config.traineeId, {
    onToolResult: ({ tool, status, result }) =>
      ctx.recordAudit({
        category: 'mcp',
        action: `mcp.${tool}`,
        status,
        targetTraineeId: config.traineeId,
        metadata:
          result && result.ok
            ? { addedMl: result.addedMl, replayed: result.replayed }
            : result && !result.ok
              ? { code: result.code }
              : undefined,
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
});

// Stateless server: no standalone SSE stream and no session to delete.
const methodNotAllowed = withTelemetryHandler('/api/mcp', async () =>
  json(405, { error: 'Method not allowed' }, { Allow: 'POST' })
);
export const GET = methodNotAllowed;
export const DELETE = methodNotAllowed;
