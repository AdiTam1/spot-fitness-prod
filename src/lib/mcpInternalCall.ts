/**
 * Calls one of the app's own route handlers in-process with a short-lived session minted for the token's trainee,
 * so agents get exactly the behaviour (validation, quotas, notifications, locking) of the app itself. The minted
 * cookie never leaves this process. Only used after the MCP scope guard has passed.
 */
import { NextRequest } from 'next/server';
import type { TraineeProfile } from '@/types/nutrition';
import { SESSION_COOKIE_NAME, signSessionToken } from '@/lib/serverAuth';

type Handler = (req: NextRequest) => Promise<Response> | Response;

/** The MCP function may run 60 s at most: stop waiting a little earlier so the agent gets a clear answer instead of a platform timeout. */
export const AI_CALL_TIMEOUT_MS = 52_000;

export async function callAppRoute(
  t: TraineeProfile,
  path: string,
  load: () => Promise<{ GET?: Handler; POST?: Handler }>,
  payload?: unknown,
  method: 'GET' | 'POST' = 'POST'
): Promise<{ status: number; json: Record<string, unknown> }> {
  const session = signSessionToken({ id: t.id, email: t.email, name: t.name, role: 'trainee', status: 'active', sv: Math.max(1, Number(t.sessionVersion) || 1) });
  const headers: Record<string, string> = { cookie: `${SESSION_COOKIE_NAME}=${session}`, 'x-forwarded-for': '127.0.0.1' };
  if (method === 'POST') headers['content-type'] = 'application/json';
  const req = new NextRequest(`http://internal.invalid${path}`, { method, headers, ...(method === 'POST' ? { body: JSON.stringify(payload ?? {}) } : {}) });
  const mod = await load();
  const handler = method === 'GET' ? mod.GET : mod.POST;
  if (!handler) return { status: 500, json: {} };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<null>((resolve) => {
    timer = setTimeout(() => resolve(null), AI_CALL_TIMEOUT_MS);
  });
  const res = await Promise.race([Promise.resolve(handler(req)), timedOut]);
  clearTimeout(timer);
  if (!res) return { status: 504, json: { error: 'The request took too long. Try again, with fewer or smaller images or a shorter text.' } };
  let json: Record<string, unknown> = {};
  try {
    json = (await res.json()) as Record<string, unknown>;
  } catch {
    // non-JSON answer
  }
  return { status: res.status, json };
}
