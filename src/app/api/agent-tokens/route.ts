/**
 * Manage the signed-in trainee's personal agent tokens (MCP stage 1).
 *
 * GET  -> list (never returns hashes or secrets)
 * POST -> { action: 'create' | 'revoke' | 'revoke-all' | 'set-access' }
 *   create requires: the declaration that the connection prompt was copied and already sent to the agent, the account password again, the "I will not paste this token into any chat" acknowledgement,
 *   and a live trainee session. The raw token is returned exactly once.
 * Fails closed (404) unless MCP_AGENT_TOKENS_ENABLED === 'true'. Trainees only.
 */
import { NextRequest, NextResponse } from 'next/server';
import { sanitizeText, verifyCsrfOrigin, verifyPassword } from '@/lib/serverAuth';
import { authenticateActiveSession } from '@/lib/liveAuth';
import { consumePersistentRateLimitsSql } from '@/lib/supabase';
import { getSingleTraineeFromServer } from '@/lib/serverStore';
import { readJsonBounded } from '@/lib/boundedBody';
import { withTelemetryHandler, type ApiTelemetryContext } from '@/lib/telemetry/withApiTelemetry';
import { buildAgentConnectionPrompt, isAgentPromptLang } from '@/lib/agentPrompt';
import {
  agentTokensEnabled,
  createAgentToken,
  publicAgentTokens,
  revokeAgentToken,
  revokeAllAgentTokens,
  setAgentAccessDisabled,
  AGENT_PRESETS,
} from '@/lib/agentTokens';
import type { AgentPreset } from '@/types/nutrition';

export const dynamic = 'force-dynamic';
export const fetchCache = 'force-no-store';

// Wrong-password attempts per user (in memory; the shared DB limiter below covers other instances).
const PW_FAIL_MAX = 5;
const PW_FAIL_WINDOW_MS = 10 * 60 * 1000;
const pwFailures = new Map<string, { count: number; resetAt: number }>();
function pwLocked(id: string): boolean {
  const r = pwFailures.get(id);
  if (!r) return false;
  if (r.resetAt <= Date.now()) {
    pwFailures.delete(id);
    return false;
  }
  return r.count >= PW_FAIL_MAX;
}
function pwFailed(id: string) {
  const r = pwFailures.get(id);
  if (!r || r.resetAt <= Date.now()) pwFailures.set(id, { count: 1, resetAt: Date.now() + PW_FAIL_WINDOW_MS });
  else r.count++;
}

const noStore = { 'Cache-Control': 'no-store' };
const json = (status: number, body: unknown) => NextResponse.json(body, { status, headers: noStore });

async function requireTrainee(request: NextRequest): Promise<{ res: NextResponse } | { id: string }> {
  if (!agentTokensEnabled()) return { res: json(404, { error: 'Not found' }) };
  const auth = await authenticateActiveSession(request, { touchLastSeen: false });
  if (!auth.ok) return { res: auth.response as NextResponse };
  if (auth.session.role !== 'trainee') return { res: json(403, { error: 'נדרשת התחברות כמתאמן' }) };
  return { id: auth.session.id };
}

export const GET = withTelemetryHandler('/api/agent-tokens', async (request: NextRequest) => {
  const who = await requireTrainee(request);
  if ('res' in who) return who.res;
  const t = await getSingleTraineeFromServer(who.id);
  if (!t) return json(404, { error: 'Not found' });
  return json(200, {
    tokens: publicAgentTokens(t),
    accessDisabled: t.agentAccessDisabled === true,
    presets: Object.keys(AGENT_PRESETS),
    serverUrl: `${request.nextUrl.origin}/api/mcp`,
  });
});

export const POST = withTelemetryHandler('/api/agent-tokens', async (request: NextRequest, ctx: ApiTelemetryContext) => {
  if (!agentTokensEnabled()) return json(404, { error: 'Not found' });
  if (!verifyCsrfOrigin(request)) return json(403, { error: 'בקשה אינה מורשית' });
  const who = await requireTrainee(request);
  if ('res' in who) return who.res;
  ctx.setActor({ id: who.id, role: 'trainee' });

  const body = await readJsonBounded(request, 4 * 1024);
  if (!body.ok || !body.value || typeof body.value !== 'object' || Array.isArray(body.value)) {
    return json(400, { error: 'גוף הבקשה אינו תקין' });
  }
  const b = body.value as Record<string, unknown>;
  const audit = (action: string, status: 'success' | 'denied', metadata?: Record<string, unknown>) =>
    ctx.recordAudit({ category: 'mcp', action, status, targetTraineeId: who.id, metadata });

  switch (b.action) {
    case 'create': {
      // Re-authentication: a stolen or left-open session must not be enough to mint a long-lived token.
      const db = await consumePersistentRateLimitsSql({ actorKey: `agenttok:create:${who.id}`, hourLimit: 20, dayLimit: 60 });
      if (pwLocked(who.id) || (db.available && !db.allowed)) return json(429, { error: 'יותר מדי ניסיונות, נסה שוב מאוחר יותר' });

      if (b.promptSentToAgent !== true) {
        return json(400, { error: 'יש להעתיק את ההוראות, לשלוח אותן לסוכן ולאשר זאת לפני יצירת טוקן', code: 'PROMPT_ACK_REQUIRED' });
      }
      if (b.acknowledgedNoPaste !== true) {
        return json(400, { error: 'יש לאשר שלא תכתוב את הטוקן בצ׳אט', code: 'ACK_REQUIRED' });
      }
      const preset = String(b.preset || '') as AgentPreset;
      if (!Object.hasOwn(AGENT_PRESETS, preset)) return json(400, { error: 'סוג הרשאה לא מוכר', code: 'INVALID_INPUT' });
      const name = sanitizeText(b.name, 40);
      const password = typeof b.password === 'string' ? b.password : '';
      const full = await getSingleTraineeFromServer(who.id);
      if (!full) return json(404, { error: 'Not found' });
      if (!password || !verifyPassword(password, full.password || '')) {
        pwFailed(who.id);
        audit('agent_token.create', 'denied', { reason: 'bad_password' });
        return json(403, { error: 'הסיסמה שגויה', code: 'BAD_PASSWORD' });
      }
      const days = b.expiresInDays === undefined || b.expiresInDays === null ? undefined : Number(b.expiresInDays);
      const created = await createAgentToken(who.id, { name, preset, expiresInDays: days, guideVersion: b.guideVersion });
      if (!created.ok) {
        audit('agent_token.create', 'denied', { reason: created.code });
        return json(created.code === 'LIMIT' ? 409 : 400, {
          error: created.code === 'LIMIT' ? 'הגעת למספר הסוכנים המרבי. נתק סוכן קיים כדי להוסיף חדש' : 'בקשה לא תקינה',
          code: created.code,
        });
      }
      audit('agent_token.create', 'success', { agentId: created.entry.id, preset });
      const serverUrl = `${request.nextUrl.origin}/api/mcp`;
      return json(201, {
        token: created.token, // shown once, never stored in clear
        id: created.entry.id,
        connectionPrompt: buildAgentConnectionPrompt(serverUrl, isAgentPromptLang(b.lang) ? b.lang : 'en', preset),
        serverUrl,
      });
    }
    case 'revoke': {
      const id = typeof b.id === 'string' ? b.id.slice(0, 40) : '';
      const ok = id ? await revokeAgentToken(who.id, id) : false;
      audit('agent_token.revoke', ok ? 'success' : 'denied', { agentId: id });
      return ok ? json(200, { ok: true }) : json(404, { error: 'Not found' });
    }
    case 'revoke-all': {
      const count = await revokeAllAgentTokens(who.id);
      audit('agent_token.revoke_all', 'success', { count });
      return json(200, { ok: true, revoked: count });
    }
    case 'set-access': {
      const disabled = b.disabled === true;
      await setAgentAccessDisabled(who.id, disabled);
      audit('agent_token.set_access', 'success', { disabled });
      return json(200, { ok: true, accessDisabled: disabled });
    }
    default:
      return json(400, { error: 'פעולה לא מוכרת' });
  }
});
