/**
 * Shared in-transaction / per-call check for agent calls (MCP). One implementation so that revocation rules cannot
 * drift between tools. Used inside updateTraineeAtomic updaters (writes) and right after a trainee read (reads).
 */
import { sessionVersionOf } from '@/lib/agentTokens';
import type { AgentScope, TraineeProfile } from '@/types/nutrition';

export type AgentCallContext = {
  /** Stage 0 static token pin. */
  requiredSessionVersion?: number;
  /** Personal agent token that authorised the call. */
  agentToken?: { id: string; hash: string };
  /** The user confirmed a write more than 14 days back (from OLD_DATE_CONFIRM). Set per tool call, never stored. */
  oldDateConfirmToken?: string;
};

export type GuardFailure = { code: 'INACTIVE' | 'REVOKED'; message: string };

export function checkAgentCall(
  t: Pick<TraineeProfile, 'status' | 'sessionVersion' | 'agentTokens' | 'agentAccessDisabled'>,
  ctx: AgentCallContext,
  scope: AgentScope,
  nowMs: number
): GuardFailure | null {
  if ((t.status || 'active') !== 'active') return { code: 'INACTIVE', message: 'Account is not active' };
  const sv = sessionVersionOf(t);
  if (ctx.requiredSessionVersion !== undefined && sv !== ctx.requiredSessionVersion) {
    return { code: 'REVOKED', message: 'Agent access was revoked (the account credentials changed)' };
  }
  if (ctx.agentToken) {
    const e = (t.agentTokens || []).find((x) => x.id === ctx.agentToken!.id);
    const live =
      e &&
      !e.revokedAt &&
      e.hash === ctx.agentToken.hash &&
      !(e.expiresAt && Date.parse(e.expiresAt) <= nowMs) &&
      t.agentAccessDisabled !== true &&
      e.sv === sv &&
      e.scopes.includes(scope);
    if (!live) return { code: 'REVOKED', message: 'Agent access was revoked' };
  } else if (scope !== 'water:write') {
    // Only personal tokens can use the diary tools. The stage 0 static token is water-only.
    return { code: 'REVOKED', message: 'This credential cannot use this tool' };
  }
  return null;
}
