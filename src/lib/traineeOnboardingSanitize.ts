/**
 * Bounds for the onboarding profile a trainee uploads (`trainee-self-update`) or a coach client re-sends
 * (`coach-update-trainee-log`). Same limits as the coach's own override editor (arrays: 20 x 80 chars, notes 300/400).
 * Unknown keys are dropped, so nothing unbounded can ride along; absent fields fall back to the stored value.
 */
import { sanitizeText } from '@/lib/serverAuth';
import type { TraineeOnboardingData } from '@/types/nutrition';

const rec = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const strArr = (v: unknown, fallback: string[]): string[] =>
  Array.isArray(v) ? v.map((x) => sanitizeText(x, 80)).filter(Boolean).slice(0, 20) : fallback;
const opt = (v: unknown, max: number, fallback: string | undefined): string | undefined =>
  typeof v === 'string' ? sanitizeText(v, max) : fallback;
const num = (v: unknown, min: number, max: number, fallback: number | undefined): number | undefined => {
  if (v === undefined || v === null || v === '') return fallback;
  const n = Number(v);
  return Number.isFinite(n) && n >= min && n <= max ? n : fallback;
};
const isoDate = (v: unknown, fallback: string | undefined): string | undefined =>
  typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v.trim()) && v.trim() >= '1900-01-01' ? v.trim() : fallback;

export function sanitizeTraineeOnboarding(raw: unknown, existing: TraineeOnboardingData | undefined): TraineeOnboardingData | undefined {
  const r = rec(raw);
  if (!r) return existing;
  const base = existing;
  const out: TraineeOnboardingData = {
    completed: typeof r.completed === 'boolean' ? r.completed : Boolean(base?.completed),
    measurementsCompleted: typeof r.measurementsCompleted === 'boolean' ? r.measurementsCompleted : Boolean(base?.measurementsCompleted),
    dietaryPreferences: strArr(r.dietaryPreferences, base?.dietaryPreferences || []),
    favoriteMustHaveFoods: strArr(r.favoriteMustHaveFoods, base?.favoriteMustHaveFoods || []),
    dislikedOrAllergies: strArr(r.dislikedOrAllergies, base?.dislikedOrAllergies || []),
    eatingChallenges: strArr(r.eatingChallenges, base?.eatingChallenges || []),
  };
  const set = <K extends keyof TraineeOnboardingData>(key: K, value: TraineeOnboardingData[K] | undefined) => {
    if (value !== undefined) out[key] = value as TraineeOnboardingData[K];
  };
  set('goal', opt(r.goal, 120, base?.goal));
  set('age', num(r.age, 10, 100, base?.age));
  set('birthDate', isoDate(r.birthDate, base?.birthDate));
  set('gender', r.gender === 'male' || r.gender === 'female' ? r.gender : base?.gender);
  set('heightCm', num(r.heightCm, 100, 250, base?.heightCm));
  for (const key of ['activityLevel', 'strengthWorkoutsPerWeek', 'walkingSessionsPerWeek', 'sleepHours'] as const) {
    set(key, opt(r[key], 120, base?.[key]));
  }
  for (const key of [
    'activityLevelNote',
    'strengthWorkoutsNote',
    'walkingSessionsNote',
    'sleepHoursNote',
    'dietaryPreferencesNote',
    'favoriteMustHaveFoodsNote',
    'dislikedOrAllergiesNote',
  ] as const) {
    set(key, opt(r[key], 300, base?.[key]));
  }
  set('scheduleAndNotes', opt(r.scheduleAndNotes, 400, base?.scheduleAndNotes));
  set('estimatedBmr', num(r.estimatedBmr, 300, 10000, base?.estimatedBmr));
  set('estimatedTdee', num(r.estimatedTdee, 300, 15000, base?.estimatedTdee));
  set('completedAt', opt(r.completedAt, 40, base?.completedAt));
  return out;
}
