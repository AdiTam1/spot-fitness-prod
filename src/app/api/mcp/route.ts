/**
 * MCP proof of concept (stage 0): a remote MCP server over Streamable HTTP exposing
 * ONE write tool, `log_water`, for ONE trainee.
 *
 * Auth here is a static bearer token and is NOT the final design (stage 1 replaces it
 * with OAuth 2.1 + per-agent scoped, revocable tokens). It fails closed: with
 * MCP_POC_TOKEN (>= 32 chars) or MCP_POC_TRAINEE_ID unset, the endpoint answers 404.
 * No cookie is read, so there is no CSRF surface and verifyCsrfOrigin does not apply.
 * Stateless (a fresh server + transport per request) and plain JSON responses, so it
 * works on serverless without long-lived SSE connections.
 */
import { NextRequest, NextResponse } from 'next/server';
import crypto from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { z } from 'zod';
import { checkRateLimit } from '@/lib/serverAuth';
import {
  logWaterForTrainee,
  WATER_MAX_ML_PER_CALL,
  WATER_MIN_ML,
} from '@/lib/mcpWater';
import { withTelemetryHandler } from '@/lib/telemetry/withApiTelemetry';

export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

const MAX_BODY_BYTES = 16 * 1024;
const MIN_TOKEN_LENGTH = 32;

function sha256(value: string): Buffer {
  return crypto.createHash('sha256').update(value).digest();
}

function getPocConfig(): { token: string; traineeId: string } | null {
  const token = process.env.MCP_POC_TOKEN || '';
  const traineeId = process.env.MCP_POC_TRAINEE_ID || '';
  if (token.length < MIN_TOKEN_LENGTH || !traineeId) return null;
  return { token, traineeId };
}

function bearerMatches(request: NextRequest, expected: string): boolean {
  const header = request.headers.get('authorization') || '';
  const m = /^Bearer\s+(\S+)$/i.exec(header);
  if (!m) return false;
  // Hash both sides so the comparison is constant-time regardless of length.
  return crypto.timingSafeEqual(sha256(m[1]), sha256(expected));
}

function buildServer(traineeId: string): McpServer {
  const server = new McpServer({ name: 'spot-fitness', version: '0.1.0' });
  server.registerTool(
    'log_water',
    {
      title: 'Log water intake',
      description:
        "Add water to the user's intake for today (Israel time). The amount is ADDED to today's total, not set. Send a unique idempotency_key per intended drink so a retry is not counted twice.",
      inputSchema: {
        amount_ml: z
          .number()
          .int()
          .min(WATER_MIN_ML)
          .max(WATER_MAX_ML_PER_CALL)
          .describe('Amount of water in milliliters'),
        idempotency_key: z
          .string()
          .regex(/^[A-Za-z0-9_-]{8,64}$/)
          .optional()
          .describe('Unique id for this drink (8-64 chars: A-Z a-z 0-9 _ -)'),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    async ({ amount_ml, idempotency_key }) => {
      const result = await logWaterForTrainee(traineeId, amount_ml, idempotency_key);
      if (!result.ok) {
        return {
          isError: true,
          content: [{ type: 'text' as const, text: `${result.code}: ${result.message}` }],
        };
      }
      const text = result.replayed
        ? `Already recorded. Today's total: ${result.totalMl} ml (goal ${result.goalCups} cups).`
        : `Added ${result.addedMl} ml. Today's total: ${result.totalMl} ml (goal ${result.goalCups} cups).`;
      return {
        content: [{ type: 'text' as const, text }],
        structuredContent: { ...result },
      };
    }
  );
  return server;
}

function json(status: number, body: unknown, headers: Record<string, string> = {}) {
  return NextResponse.json(body, {
    status,
    headers: { 'Cache-Control': 'no-store', ...headers },
  });
}

export const POST = withTelemetryHandler('/api/mcp', async (request, ctx) => {
  const config = getPocConfig();
  if (!config) return json(404, { error: 'Not found' });

  if (!bearerMatches(request, config.token)) {
    ctx.setErrorCode('MCP_UNAUTHORIZED', 'invalid bearer token');
    return json(401, { error: 'Unauthorized' }, { 'WWW-Authenticate': 'Bearer' });
  }

  const limit = checkRateLimit(`mcp-poc:${sha256(config.token).toString('hex')}`, 30, 60);
  if (!limit.allowed) {
    return json(429, { error: 'Too many requests' }, { 'Retry-After': String(limit.resetInSec) });
  }

  const declared = Number(request.headers.get('content-length') || 0);
  if (declared > MAX_BODY_BYTES) return json(413, { error: 'Payload too large' });
  const raw = await request.text();
  if (Buffer.byteLength(raw) > MAX_BODY_BYTES) return json(413, { error: 'Payload too large' });
  let parsedBody: unknown;
  try {
    parsedBody = JSON.parse(raw);
  } catch {
    return json(400, { error: 'Invalid JSON' });
  }

  const server = buildServer(config.traineeId);
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    const res = await transport.handleRequest(request, { parsedBody });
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
