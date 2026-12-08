/**
 * Workout types a trainee may log. The coach chooses them (activityTargets.workoutTypes); when the list is empty the app
 * offers DEFAULT_WORKOUT_TYPES. This file is the ONLY place that spells the default list: the trainee and coach screens,
 * /api/data, the DB loader and the MCP tools all import it (an architecture guard fails the build if a copy appears).
 */
import type { TraineeProfile } from '@/types/nutrition';

export const DEFAULT_WORKOUT_TYPES: readonly string[] = ['אימון כוח A', 'אימון כוח B', 'Full Body'];

/** Quick-add chips in the coach's activity settings: the defaults first, then more common types. */
export const WORKOUT_TYPE_SUGGESTIONS: readonly string[] = [
  ...DEFAULT_WORKOUT_TYPES.slice(0, 2),
  'אימון כוח C',
  ...DEFAULT_WORKOUT_TYPES.slice(2),
  'פלג גוף עליון',
  'פלג גוף תחתון',
  'Push (דחיפה)',
  'Pull (משיכה)',
  'Legs (רגליים)',
  'פילאטיס / ליבה',
];

export function allowedWorkoutTypes(t: Pick<TraineeProfile, 'activityTargets'>): string[] {
  const own = (t.activityTargets?.workoutTypes || []).filter((x) => typeof x === 'string' && x.trim());
  return own.length > 0 ? own : [...DEFAULT_WORKOUT_TYPES];
}

/** The listed spelling of `raw` (ignoring spaces and letter case), or null when it is not one of the trainee's types. */
export function matchWorkoutType(t: Pick<TraineeProfile, 'activityTargets'>, raw: string): string | null {
  const want = raw.trim().toLowerCase();
  return allowedWorkoutTypes(t).find((x) => x.trim().toLowerCase() === want) ?? null;
}

/** Trimmed list without duplicates (ignoring spaces and letter case); the first spelling wins. */
export function dedupeWorkoutTypes(list: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const clean = raw.trim();
    const key = clean.toLowerCase();
    if (!clean || seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
  }
  return out;
}
