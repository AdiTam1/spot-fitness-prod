/**
 * Workout types a trainee may log. The coach chooses them (activityTargets.workoutTypes); when the list is empty the app
 * offers DEFAULT_WORKOUT_TYPES. Server-side checks (MCP, /api/data) read the list from here.
 */
import type { TraineeProfile } from '@/types/nutrition';

export const DEFAULT_WORKOUT_TYPES: readonly string[] = ['אימון כוח A', 'אימון כוח B', 'Full Body'];

export function allowedWorkoutTypes(t: Pick<TraineeProfile, 'activityTargets'>): string[] {
  const own = (t.activityTargets?.workoutTypes || []).filter((x) => typeof x === 'string' && x.trim());
  return own.length > 0 ? own : [...DEFAULT_WORKOUT_TYPES];
}

/** The listed spelling of `raw` (ignoring spaces and letter case), or null when it is not one of the trainee's types. */
export function matchWorkoutType(t: Pick<TraineeProfile, 'activityTargets'>, raw: string): string | null {
  const want = raw.trim().toLowerCase();
  return allowedWorkoutTypes(t).find((x) => x.trim().toLowerCase() === want) ?? null;
}
