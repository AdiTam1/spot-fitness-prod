/**
 * MCP proof of concept: the single write action exposed to agents (log water).
 *
 * Deliberately independent of /api/data. Writes go through updateTraineeAtomic
 * (CAS) and reuse the trainee's `recentIdempotencyKeys` so an agent retry never
 * double-counts. Water is stored in cups (1 cup = 250 ml, 2 decimals), capped at
 * 50 cups/day exactly like the app UI and /api/data.
 */
import { updateTraineeAtomic } from '@/lib/serverStore';
import type { DailyLog, TraineeProfile } from '@/types/nutrition';

export const WATER_CUP_ML = 250;
export const WATER_MAX_CUPS_PER_DAY = 50;
export const WATER_MIN_ML = 50;
export const WATER_MAX_ML_PER_CALL = 2000;
const IDEM_RE = /^[A-Za-z0-9_-]{8,64}$/;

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
        | 'DATE_BLOCKED'
        | 'DAILY_CAP';
      message: string;
    };

export async function logWaterForTrainee(
  traineeId: string,
  amountMl: number,
  idempotencyKey?: string,
  now: Date = new Date()
): Promise<LogWaterResult> {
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
  if (idempotencyKey !== undefined && !IDEM_RE.test(idempotencyKey)) {
    return {
      ok: false,
      code: 'INVALID_INPUT',
      message: 'idempotency_key must be 8-64 chars of A-Z a-z 0-9 _ -',
    };
  }

  const date = israelDateKey(now);
  const scopeKey = idempotencyKey ? `mcp:water:${traineeId}:${idempotencyKey}` : '';
  const addCups = amountMl / WATER_CUP_ML;

  let outcome: LogWaterResult | null = null;

  const { prev } = await updateTraineeAtomic(traineeId, (t: TraineeProfile) => {
    outcome = null; // the updater can run again after a CAS conflict
    const curDay: DailyLog | undefined = t.logs?.[date];

    if (t.status !== 'active') {
      outcome = { ok: false, code: 'INACTIVE', message: 'Account is not active' };
      return t;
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

    if (scopeKey && (t.recentIdempotencyKeys || []).some((e) => e && e.key === scopeKey)) {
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

    const keys = scopeKey
      ? [
          ...(t.recentIdempotencyKeys || []).filter((e) => e && e.key !== scopeKey),
          { key: scopeKey, action: 'mcp.log_water', at: new Date().toISOString() },
        ].slice(-30)
      : t.recentIdempotencyKeys;

    return {
      ...t,
      logs: { ...(t.logs || {}), [date]: nextDay },
      recentIdempotencyKeys: keys,
    };
  });

  if (!prev) {
    return { ok: false, code: 'NOT_FOUND', message: 'Trainee not found' };
  }
  return (
    outcome ?? { ok: false, code: 'NOT_FOUND', message: 'Trainee not found' }
  );
}
