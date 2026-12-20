/**
 * Coach restrictions that the trainee UI applies and the server must enforce too, for anyone who talks to the API directly.
 * Pure functions: each returns a Hebrew error message (the app's UI language) or null when the write is allowed.
 */
import { addDaysIso, getResolvedTraineeDateRange, isDateActiveForTrainee, isMetricScheduledForDate, isTodayObservationRestricted } from '@/lib/dateUtils';
import { matchWorkoutType, stampWorkoutLog } from '@/lib/workoutTypes';
import { MAX_MEALS_PER_DAY } from '@/lib/traineeMealGuard';
import type { BodyMeasurementEntry, TraineeProfile, WeeklyCheckInEntry } from '@/types/nutrition';

type DailyLog = TraineeProfile['logs'][string];

/**
 * Extra days before the coach's window that are still accepted. The offline outbox replays a save later, possibly after
 * midnight; refusing it would silently lose what the trainee entered while the day was open.
 */
export const DATE_WINDOW_GRACE_DAYS = 2;

type DateFields = Pick<TraineeProfile, 'blockedDates' | 'activeDateRange' | 'observationDates' | 'logs' | 'restrictToObservationDaysWhenTodayIsObservation'>;

export function traineeDateWriteError(t: DateFields, dateKey: string, todayIso: string): string | null {
  if ((t.blockedDates || []).includes(dateKey)) return 'תאריך זה נחסם לעריכה ע"י המאמן';
  if (isDateActiveForTrainee(dateKey, t, todayIso)) return null;
  if (!isTodayObservationRestricted(t, todayIso)) {
    const { minIso, maxIso } = getResolvedTraineeDateRange(t, todayIso);
    // minIso '' = no lower bound: then only a date past maxIso can get here, and the grace does not apply to it
    if (minIso && dateKey >= addDaysIso(minIso, -DATE_WINDOW_GRACE_DAYS) && dateKey <= maxIso) return null;
    return 'התאריך הזה אינו פתוח לעדכון (המאמן קובע אילו ימים פתוחים)';
  }
  return 'היום הוא יום תשקיף והמאמן הגביל את ההזנה לימי תשקיף בלבד';
}

export function traineeWeightWriteError(t: Pick<TraineeProfile, 'metricsSchedule'>, dateKey: string): string | null {
  return isMetricScheduledForDate(t, 'weight', dateKey) ? null : 'השקילה אינה פתוחה בתאריך הזה לפי תזמון המאמן';
}

/** `current` is the type already stored for that day: keeping it is never an error (the coach may have removed it since). */
export function traineeWorkoutTypeError(t: Pick<TraineeProfile, 'activityTargets'>, type: string, current?: string): string | null {
  const clean = type.trim();
  if (!clean) return null;
  if (current && current.trim().toLowerCase() === clean.toLowerCase()) return null;
  return matchWorkoutType(t, clean) ? null : 'סוג האימון הזה אינו ברשימה שהמאמן הגדיר';
}

/** `workoutTypeId` is server-owned: a client that does not know it must not make an unchanged day look edited. */
function sameIgnoringServerFields(a: DailyLog, b: DailyLog): boolean {
  const strip = (d: DailyLog) => {
    if (!d.workoutLog || d.workoutLog.workoutTypeId === undefined) return d;
    const { workoutTypeId: _id, ...wl } = d.workoutLog;
    void _id;
    return { ...d, workoutLog: wl };
  };
  return JSON.stringify(strip(a)) === JSON.stringify(strip(b));
}

/** Re-derives `workoutTypeId` for every day whose workout log changed or lacks one (full-save paths). Never touches other fields. */
export function stampWorkoutTypeIds(
  t: Pick<TraineeProfile, 'activityTargets'>,
  stored: TraineeProfile['logs'] | undefined,
  next: TraineeProfile['logs']
): TraineeProfile['logs'] {
  if (!next) return next;
  let out: TraineeProfile['logs'] | null = null;
  for (const [dateKey, day] of Object.entries(next)) {
    if (!day?.workoutLog || !/^\d{4}-\d{2}-\d{2}$/.test(dateKey)) continue;
    const stamped = stampWorkoutLog(t, stored?.[dateKey]?.workoutLog, day.workoutLog);
    if (JSON.stringify(stamped) !== JSON.stringify(day.workoutLog)) {
      out = out || { ...next };
      out[dateKey] = { ...day, workoutLog: stamped };
    }
  }
  return out || next;
}

/**
 * Full-save path (`trainee-self-update`): the client sends every day, so a day that differs from the stored one is a change.
 * Changes to days the trainee may not edit, and workout types / weights the coach closed, are undone; everything else passes.
 */
export function revertDisallowedTraineeLogChanges(
  existing: Pick<TraineeProfile, 'blockedDates' | 'activeDateRange' | 'observationDates' | 'logs' | 'restrictToObservationDaysWhenTodayIsObservation' | 'metricsSchedule' | 'activityTargets'>,
  incoming: TraineeProfile['logs'],
  todayIso: string
): TraineeProfile['logs'] {
  const out: TraineeProfile['logs'] = { ...incoming };
  for (const [dateKey, day] of Object.entries(incoming || {})) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(dateKey) || !day) continue;
    const stored = existing.logs?.[dateKey];
    if (stored && sameIgnoringServerFields(stored, day)) continue;
    if (traineeDateWriteError(existing, dateKey, todayIso)) {
      if (stored) out[dateKey] = stored;
      else delete out[dateKey];
      continue;
    }
    let next = day;
    // coach-owned day fields: the trainee's copy never changes them (see patch-day-metrics)
    if (next.isObservationDay !== stored?.isObservationDay) {
      const { isObservationDay: _o, ...rest } = next;
      void _o;
      next = stored?.isObservationDay !== undefined ? { ...rest, isObservationDay: stored.isObservationDay } : (rest as typeof day);
    }
    // the goal is 12 cups everywhere (emptyDay in the UI and server); a new day cannot start with another one
    const goal = stored?.waterGoal ?? 12;
    if (next.waterGoal !== undefined && next.waterGoal !== goal) {
      next = { ...next, waterGoal: goal };
    }
    // meals per day: stored meals always stay, new slots are accepted only up to the cap (same rule as upsert-meal-slot)
    const incomingSlots = Object.keys(next.meals || {});
    if (incomingSlots.length > MAX_MEALS_PER_DAY) {
      const storedSlots = new Set(Object.keys(stored?.meals || {}));
      const keep = new Set<string>(incomingSlots.filter((k) => storedSlots.has(k)));
      for (const k of incomingSlots) {
        if (keep.size >= Math.max(MAX_MEALS_PER_DAY, storedSlots.size)) break;
        keep.add(k);
      }
      next = { ...next, meals: Object.fromEntries(Object.entries(next.meals).filter(([k]) => keep.has(k))) };
    }
    const wt = day.workoutLog?.workoutType;
    if (wt && traineeWorkoutTypeError(existing, wt, stored?.workoutLog?.workoutType)) {
      const { workoutLog: _drop, ...rest } = next;
      void _drop;
      next = stored?.workoutLog ? { ...rest, workoutLog: stored.workoutLog } : (rest as typeof day);
    }
    if (next.weightKg !== undefined && next.weightKg !== stored?.weightKg && traineeWeightWriteError(existing, dateKey)) {
      const { weightKg: _w, ...rest } = next;
      void _w;
      next = stored?.weightKg !== undefined ? { ...rest, weightKg: stored.weightKg } : (rest as typeof day);
    }
    if (next !== day) out[dateKey] = next;
  }
  return out;
}

// ---------------------------------------------------------------------------------------------------------------------
// weightHistory / measurementsHistory / weeklyCheckIns saved through the full-save path
// ---------------------------------------------------------------------------------------------------------------------

type HistoryPolicyContext = Pick<TraineeProfile, 'blockedDates' | 'activeDateRange' | 'observationDates' | 'logs' | 'restrictToObservationDaysWhenTodayIsObservation' | 'metricsSchedule'>;

const ISO_DATE_ONLY = /^\d{4}-\d{2}-\d{2}$/;
/** Markers the app itself writes: the start label, "today" at onboarding, and the onboarding timestamp. */
const isMarkerDate = (d: string) => d === 'התחלה' || d === 'היום' || /^\d{4}-\d{2}-\d{2}T[\d:.+\-Z]{4,40}$/.test(d);

function scheduleClosed(t: HistoryPolicyContext, key: 'weight' | 'measurements' | 'weeklyCheckIn'): boolean {
  return (t.metricsSchedule?.[key]?.mode ?? (key === 'weeklyCheckIn' ? 'hidden' : 'interval')) === 'hidden';
}

function guardEntries<T>(
  prev: readonly T[] | undefined,
  next: readonly T[],
  keyOf: (e: T) => string,
  dateOf: (e: T) => string,
  allowed: (e: T, date: string) => boolean,
  acceptMarkers: boolean
): T[] {
  const prevByKey = new Map((prev || []).map((e) => [keyOf(e), e]));
  const out: T[] = [];
  for (const entry of next) {
    const old = prevByKey.get(keyOf(entry));
    if (old && JSON.stringify(old) === JSON.stringify(entry)) {
      out.push(entry);
      continue;
    }
    const date = dateOf(entry);
    const ok = ISO_DATE_ONLY.test(date) ? allowed(entry, date) : acceptMarkers && isMarkerDate(date);
    if (ok) out.push(entry);
    else if (old) out.push(old);
  }
  return out;
}

/**
 * Weigh-ins: a new or changed ISO-dated entry needs an open weigh-in day (the app saves it for the selected day) inside
 * the coach's date window. Non-date text is accepted only as the app's own markers. Deletions are the trainee's own.
 */
export function guardWeightHistory<T extends { date: string }>(existing: HistoryPolicyContext, prev: readonly T[] | undefined, next: readonly T[], todayIso: string): T[] {
  return guardEntries(prev, next, (e) => e.date, (e) => e.date, (_e, date) => !traineeWeightWriteError(existing, date) && !traineeDateWriteError(existing, date, todayIso), true);
}

/**
 * Measurements and weekly check-ins are saved by the app with TODAY's date although the screen opens on the selected
 * day, so the exact day cannot be enforced without refusing real saves. What is enforced: the coach switched the
 * feature off ('hidden'), a sane date, and the date window.
 */
export function guardMeasurementsHistory(existing: HistoryPolicyContext, prev: readonly BodyMeasurementEntry[] | undefined, next: readonly BodyMeasurementEntry[], todayIso: string): BodyMeasurementEntry[] {
  const closed = scheduleClosed(existing, 'measurements');
  return guardEntries(prev, next, (e) => e.date, (e) => e.date, (_e, date) => !closed && !traineeDateWriteError(existing, date, todayIso), false);
}

export function guardWeeklyCheckIns(existing: HistoryPolicyContext, prev: readonly WeeklyCheckInEntry[] | undefined, next: readonly WeeklyCheckInEntry[], todayIso: string): WeeklyCheckInEntry[] {
  const closed = scheduleClosed(existing, 'weeklyCheckIn');
  return guardEntries(prev, next, (e) => e.id, (e) => e.date, (_e, date) => !closed && !traineeDateWriteError(existing, date, todayIso), false);
}
