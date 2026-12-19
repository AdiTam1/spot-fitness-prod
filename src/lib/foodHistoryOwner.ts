import { sanitizeText } from '@/lib/serverAuth';
import { authorizeTraineeAiTargetOnServer } from '@/lib/serverStore';
import type { AuthSessionUser } from '@/types/nutrition';

export type HistoryOwner =
  | { ok: true; userId: string }
  | { ok: false; status: number; error: string; code: string };

/**
 * Whose history a request reads or writes: the caller's own, or (coach/admin only, with access to that
 * trainee) the trainee named by `traineeId`. A trainee can only name themselves.
 */
export async function resolveHistoryOwner(
  session: AuthSessionUser,
  rawTraineeId: unknown
): Promise<HistoryOwner> {
  const requested = sanitizeText(typeof rawTraineeId === 'string' ? rawTraineeId : '', 120);
  if (!requested || requested === session.id) return { ok: true, userId: session.id };
  if (session.role === 'trainee') {
    return { ok: false, status: 403, error: 'אין הרשאה', code: 'AUTH_OR_PERMISSION' };
  }
  const access = await authorizeTraineeAiTargetOnServer(session, requested);
  if (!access.ok) {
    return { ok: false, status: access.status, error: access.error, code: access.reasonCode };
  }
  return { ok: true, userId: requested };
}
