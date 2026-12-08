/** Default weekly/daily activity targets for a trainee whose coach set none. Single definition for UI, DB loader and server. */
import { DEFAULT_WORKOUT_TYPES } from '@/lib/workoutTypes';
import type { TraineeActivityTargets } from '@/types/nutrition';

export function defaultActivityTargets(): TraineeActivityTargets {
  return {
    weeklyWorkoutsTarget: 4,
    workoutTypes: [...DEFAULT_WORKOUT_TYPES],
    weeklyCardioTarget: 3,
    cardioMode: 'both',
    cardioTargetMinutes: 35,
    dailySleepTargetHours: 7.5,
    dailyStepsTarget: 8000,
  };
}
