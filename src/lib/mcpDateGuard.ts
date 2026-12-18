/**
 * The date rules every agent write follows (same as the app's day picker): coach-locked dates,
 * the coach's past/future window and the observation-day lock. One function so water and the
 * diary tools cannot drift apart.
 */
import { getResolvedTraineeDateRange, isDateActiveForTrainee, isTodayObservationRestricted } from '@/lib/dateUtils';
import type { TraineeProfile } from '@/types/nutrition';

export type AgentDateDenial = { code: 'DATE_BLOCKED' | 'DATE_NOT_ACTIVE'; message: string };

export function agentDateDenial(t: TraineeProfile, date: string, today: string): AgentDateDenial | null {
  if ((t.blockedDates || []).includes(date)) {
    return { code: 'DATE_BLOCKED', message: 'This date is locked for editing by the coach' };
  }
  if (!isDateActiveForTrainee(date, t, today)) {
    const r = getResolvedTraineeDateRange(t, today);
    return {
      code: 'DATE_NOT_ACTIVE',
      message: isTodayObservationRestricted(t, today)
        ? 'Today is an observation day and the coach limits this trainee to observation days; this date cannot be changed'
        : r.minIso
        ? `The coach lets this trainee change only ${r.minIso} to ${r.maxIso} (plus days that already have meals); this date cannot be changed`
        : `The coach lets this trainee change dates up to ${r.maxIso} only; this date cannot be changed`,
    };
  }
  return null;
}

/** How far back agents may write (the app's own window is the coach's; this is the outer bound). */
export const AGENT_WRITE_DAYS_BACK = 14;

function shiftDateKey(dateKey: string, days: number): string {
  const d = new Date(`${dateKey}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Input checks before any read: a real YYYY-MM-DD, not in the future, not older than the write window. */
export function agentDateInputError(date: string, today: string): string | null {
  if (typeof date !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(date)) return 'date must be YYYY-MM-DD';
  const d = new Date(`${date}T00:00:00Z`);
  if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== date) return 'date must be YYYY-MM-DD';
  if (date > today) return 'Future dates cannot be logged';
  if (date < shiftDateKey(today, -AGENT_WRITE_DAYS_BACK)) return `Only the last ${AGENT_WRITE_DAYS_BACK} days can be changed`;
  return null;
}
