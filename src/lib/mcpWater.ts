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
import { checkAgentCall } from '@/lib/mcpGuard';
import { updateTraineeAtomic } from '@/lib/serverStore';
import { notifyCoachesOfAgentWrite } from '@/lib/mcpCoachNotify';
import { agentDateDenial, agentDateInputError, agentOldDateGate } from '@/lib/mcpDateGuard';
import type { DailyLog, TraineeProfile } from '@/types/nutrition';

export const WATER_CUP_ML = 250;
export const WATER_MAX_CUPS_PER_DAY = 50;
export const WATER_MIN_ML = 50;
export const WATER_MAX_ML_PER_CALL = 2000;
/** mode 'set': the day's total, 0 up to the daily cap. */
export const WATER_MAX_TOTAL_ML = WATER_MAX_CUPS_PER_DAY * WATER_CUP_ML;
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
        | 'DATE_NOT_ACTIVE'
        | 'OLD_DATE_CONFIRM'
        | 'DAILY_CAP'
        | 'IDEMPOTENCY_CONFLICT';
      message: string;
      details?: Record<string, unknown>;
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
    /** YYYY-MM-DD (Israel time); defaults to today. Same date rules as the diary tools. */
    date?: string;
    /** 'add' (default): add to the day's total. 'set': the day's total becomes amountMl (to fix a mistake). */
    mode?: 'add' | 'set';
    /** The user confirmed a date more than 14 days back (token from OLD_DATE_CONFIRM). */
    oldDateConfirmToken?: string;
  } = {}
): Promise<LogWaterResult> {
  const now = opts.now ?? new Date();
  const mode = opts.mode ?? 'add';
  if (mode !== 'add' && mode !== 'set') {
    return { ok: false, code: 'INVALID_INPUT', message: "mode must be 'add' or 'set'" };
  }
  const [minMl, maxMl] = mode === 'set' ? [0, WATER_MAX_TOTAL_ML] : [WATER_MIN_ML, WATER_MAX_ML_PER_CALL];
  if (!Number.isInteger(amountMl) || amountMl < minMl || amountMl > maxMl) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      message:
        mode === 'set'
          ? `with mode 'set', amount_ml is the day's total: an integer between 0 and ${WATER_MAX_TOTAL_ML}`
          : `amount_ml must be an integer between ${WATER_MIN_ML} and ${WATER_MAX_ML_PER_CALL}`,
    };
  }
  if (opts.date !== undefined) {
    const dateError = agentDateInputError(opts.date, israelDateKey(now));
    if (dateError) return { ok: false, code: 'INVALID_INPUT', message: dateError };
  }
  if (typeof idempotencyKey !== 'string' || !MCP_IDEMPOTENCY_KEY_RE.test(idempotencyKey)) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      message: 'idempotency_key is required: 8-64 chars of A-Z a-z 0-9 _ -',
    };
  }

  const today = israelDateKey(now);
  const date = opts.date ?? today;
  // The plain "add today" fingerprint is unchanged so keys stored before date/mode existed still replay.
  const action = mode === 'add' && opts.date === undefined ? `mcp.log_water:${amountMl}` : `mcp.log_water:${mode}:${date}:${amountMl}`;
  const amountCups = amountMl / WATER_CUP_ML;

  let outcome: LogWaterResult | null = null;

  const { prev, next: writtenNext } = await updateTraineeAtomic(traineeId, (t: TraineeProfile) => {
    outcome = null; // the updater can run again after a CAS conflict
    const curDay: DailyLog | undefined = t.logs?.[date];

    const denied = checkAgentCall(t, opts, 'water:write', now.getTime());
    if (denied) {
      outcome = { ok: false, code: denied.code, message: denied.message };
      return t;
    }
    // Coach lock, coach window, observation-day lock: the same rules as every diary write.
    const dateDenied = agentDateDenial(t, date, today);
    if (dateDenied) {
      outcome = { ok: false, code: dateDenied.code, message: dateDenied.message };
      return t;
    }
    const old = agentOldDateGate({ traineeId, agentTokenId: opts.agentToken?.id, date, today, token: opts.oldDateConfirmToken, tool: 'log_water' });
    if (old) {
      outcome = { ok: false, code: old.code, message: old.message, details: old.details };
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

    const nextCups = Math.round((mode === 'set' ? amountCups : curCups + amountCups) * 100) / 100;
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
      addedMl: Math.round((nextCups - curCups) * WATER_CUP_ML),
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
  const done = outcome as LogWaterResult | null;
  if (done && done.ok) notifyCoachesOfAgentWrite(prev, writtenNext);
  return done ?? { ok: false, code: 'NOT_FOUND', message: 'Trainee not found' };
}
