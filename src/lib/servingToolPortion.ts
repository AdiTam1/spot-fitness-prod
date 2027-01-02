/** Serving tool + how full it is + the food's density -> an estimated weight. Pure: client, server and tests. */
import type { TraineeServingTool } from '@/types/nutrition';

export const FILL_LEVELS = [
  { value: 0.25, label: 'רבע' },
  { value: 0.5, label: 'חצי' },
  { value: 0.75, label: 'שלושה רבעים' },
  { value: 1, label: 'מלא עד הסוף' },
] as const;

/** From puffed or leafy food to honey. Anything else is a wrong answer, not a food. */
export const MIN_GRAMS_PER_ML = 0.02;
export const MAX_GRAMS_PER_ML = 1.6;

export function validDensity(v: unknown): number | null {
  const n = typeof v === 'number' ? v : NaN;
  return Number.isFinite(n) && n >= MIN_GRAMS_PER_ML && n <= MAX_GRAMS_PER_ML ? n : null;
}

/** Rounded to 10 g (5 g under 100 g): an estimate must not look like a weighing. */
export function estimatePortionGrams(volumeMl: number, fill: number, gramsPerMl: number): number {
  const g = volumeMl * fill * gramsPerMl;
  const step = g >= 100 ? 10 : 5;
  return g < 5 ? Math.max(1, Math.round(g)) : Math.round(g / step) * step;
}

/** A tool can be used for a portion only when its volume is known. */
export const toolsWithVolume = (tools: TraineeServingTool[]): TraineeServingTool[] => tools.filter((t) => Number(t.volumeMl) > 0);
