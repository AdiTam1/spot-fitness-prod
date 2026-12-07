/**
 * MCP proof of concept: the single write action exposed to agents (log water).
 *
 * Deliberately independent of /api/data. Writes go through updateTraineeAtomic
 * (CAS). Agent retries are de-duplicated with a REQUIRED idempotency key kept in the
 * trainee's own `recentMcpIdempotencyKeys` (separate from the offline-outbox list, so
 * agent traffic can never evict those keys). Reusing a key with a different amount is
 * rejected rather than silently ignored. Water is stored in cups (1 cup = 250 ml, 2 decimals), capped at
 * 50 cups/day exactly like the app UI and /api/data.
 */
import { updateTraineeAtomic } from '@/lib/serverStore';
import type { DailyLog, TraineeProfile } from '@/types/nutrition';

export const WATER_CUP_ML = 250;
export const WATER_MAX_CUPS_PER_DAY = 50;
export const WATER_MIN_ML = 50;
export const WATER_MAX_ML_PER_CALL = 2000;
export const MCP_IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;
const MCP_IDEMPOTENCY_WINDOW = 50;

export function israelDateKey(now: Date = new Date()): string {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Jerusalem',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).format(now);
}

export type LogWaterResult =
  | {
      ok: true;
      date: string;
      addedMl: number;
      totalMl: number;
      totalCups: number;
      goalCups: number;
      replayed: boolean;
    }
  | {
      ok: false;
      code:
        | 'INVALID_INPUT'
        | 'NOT_FOUND'
        | 'INACTIVE'
        | 'REVOKED'
        | 'DATE_BLOCKED'
        | 'DAILY_CAP'
        | 'IDEMPOTENCY_CONFLICT';
      message: string;
    };

export async function logWaterForTrainee(
  traineeId: string,
  amountMl: number,
  idempotencyKey: string,
  opts: {
    now?: Date;
    /** When set, the trainee's current sessionVersion must equal it. A password change or "log out everywhere" bumps it, which revokes the agent token. */
    requiredSessionVersion?: number;
    /** Personal agent token that authorised this call; re-validated inside the write so a revoke is immediate. */
    agentToken?: { id: string; hash: string };
  } = {}
): Promise<LogWaterResult> {
  const now = opts.now ?? new Date();
  if (
    !Number.isInteger(amountMl) ||
    amountMl < WATER_MIN_ML ||
    amountMl > WATER_MAX_ML_PER_CALL
  ) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      message: `amount_ml must be an integer between ${WATER_MIN_ML} and ${WATER_MAX_ML_PER_CALL}`,
    };
  }
  if (typeof idempotencyKey !== 'string' || !MCP_IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      message: 'idempotency_key is required: 8-64 chars of A-Z a-z 0-9 _ -',
    };
  }

  const date = israelDateKey(now);
  const action = `mcp.log_water:${amountMl}`;
  const addCups = amountMl / WATER_CUP_ML;

  let outcome: LogWaterResult | null = null;

  const { prev } = await updateTraineeAtomic(traineeId, (t: TraineeProfile) => {
    outcome = null; // the updater can run again after a CAS conflict
    const curDay: DailyLog | undefined = t.logs?.[date];

    if (t.status !== 'active') {
      outcome = { ok: false, code: 'INACTIVE', message: 'Account is not active' };
      return t;
    }
    if (
      opts.requiredSessionVersion !== undefined &&
      Math.max(1, Number(t.sessionVersion) || 1) !== opts.requiredSessionVersion
    ) {
      outcome = {
        ok: false,
        code: 'REVOKED',
        message: 'Agent access was revoked (the account credentials changed)',
      };
      return t;
    }
    if (opts.agentToken) {
      const e = (t.agentTokens || []).find((x) => x.id === opts.agentToken!.id);
      const live =
        e &&
        !e.revokedAt &&
        e.hash === opts.agentToken.hash &&
        !(e.expiresAt && Date.parse(e.expiresAt) <= now.getTime()) &&
        t.agentAccessDisabled !== true &&
        e.sv === Math.max(1, Number(t.sessionVersion) || 1) &&
        e.scopes.includes('water:write');
      if (!live) {
        outcome = { ok: false, code: 'REVOKED', message: 'Agent access was revoked' };
        return t;
      }
    }
    if ((t.blockedDates || []).includes(date)) {
      outcome = {
        ok: false,
        code: 'DATE_BLOCKED',
        message: 'This date is locked for editing by the coach',
      };
      return t;
    }

    const curCups = curDay?.waterCups || 0;
    const goalCups = curDay?.waterGoal || 12;

    const seen = (t.recentMcpIdempotencyKeys || []).find(
      (e) => e && e.key === idempotencyKey
    );
    if (seen) {
      if (seen.action !== action) {
        outcome = {
          ok: false,
          code: 'IDEMPOTENCY_CONFLICT',
          message: 'This idempotency_key was already used with a different amount',
        };
        return t;
      }
      outcome = {
        ok: true,
        date,
        addedMl: 0,
        totalMl: Math.round(curCups * WATER_CUP_ML),
        totalCups: curCups,
        goalCups,
        replayed: true,
      };
      return t;
    }

    const nextCups = Math.round((curCups + addCups) * 100) / 100;
    if (nextCups > WATER_MAX_CUPS_PER_DAY) {
      outcome = {
        ok: false,
        code: 'DAILY_CAP',
        message: `Daily water cap is ${WATER_MAX_CUPS_PER_DAY} cups`,
      };
      return t;
    }

    const nextDay: DailyLog = curDay
      ? { ...curDay, waterCups: nextCups }
      : {
          date,
          dayType: 'workout',
          waterCups: nextCups,
          waterGoal: goalCups,
          weightKg: t.currentWeight,
          meals: {},
        };

    outcome = {
      ok: true,
      date,
      addedMl: amountMl,
      totalMl: Math.round(nextCups * WATER_CUP_ML),
      totalCups: nextCups,
      goalCups: nextDay.waterGoal || goalCups,
      replayed: false,
    };

    const keys = [
      ...(t.recentMcpIdempotencyKeys || []),
      { key: idempotencyKey, action, at: new Date().toISOString() },
    ].slice(-MCP_IDEMPOTENCY_WINDOW);

    // lastUsedAt rides on a write that happens anyway; throttled so it is not rewritten on every call.
    const agentTokens =
      opts.agentToken && t.agentTokens
        ? t.agentTokens.map((e) =>
            e.id === opts.agentToken!.id &&
            (!e.lastUsedAt || now.getTime() - Date.parse(e.lastUsedAt) > 10 * 60 * 1000)
              ? { ...e, lastUsedAt: now.toISOString() }
              : e
          )
        : t.agentTokens;

    return {
      ...t,
      logs: { ...(t.logs || {}), [date]: nextDay },
      recentMcpIdempotencyKeys: keys,
      ...(agentTokens ? { agentTokens } : {}),
    };
  });

  if (!prev) {
    return { ok: false, code: 'NOT_FOUND', message: 'Trainee not found' };
  }
  return (
    outcome ?? { ok: false, code: 'NOT_FOUND', message: 'Trainee not found' }
  );
}
